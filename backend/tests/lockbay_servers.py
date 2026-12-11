"""Real loopback listeners with private state and bounded startup/teardown."""

import asyncio
import os
import re
import socket
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import uvicorn
from dev_rust import build_daemon
from main import create_app
from tests.test_architecture import REPO_ROOT
from websockets.asyncio.client import ClientConnection, connect
from websockets.typing import Origin

from core.open_workspaces_store import compute_workspace_id


@asynccontextmanager
async def python_server(repo: Path, data: Path, port: int = 0) -> AsyncGenerator[str]:
    with socket.create_server(("127.0.0.1", port)) as sock:
        port = int(sock.getsockname()[1])
        app = create_app(repo, port, os.getpid(), data / "recent_workspaces.json", True)
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", ws="websockets-sansio"))
        running = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(30):
                while not server.started:
                    if running.done():
                        await running
                        raise RuntimeError("Python listener exited before readiness")
                    await asyncio.sleep(0.02)
            yield f"http://127.0.0.1:{port}"
        finally:
            server.should_exit = True
            await asyncio.wait_for(running, 10)


async def daemon_binary() -> str:
    return await build_daemon("cargo", REPO_ROOT, os.environ.copy())


@asynccontextmanager
async def rust_server(binary: str, repo: Path, data: Path, port: int = 0) -> AsyncGenerator[str]:
    proc = await asyncio.create_subprocess_exec(
        binary,
        "--port",
        str(port),
        "--workspace",
        str(repo),
        "--data-dir",
        str(data),
        "--ephemeral-parent-pid",
        str(os.getpid()),
        "--allow-dev-origin",
        "--compat-no-auth",
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        assert proc.stderr is not None
        msg = await asyncio.wait_for(proc.stderr.readline(), 30)
        found = re.fullmatch(rb"lockbayd listening on (http://127\.0\.0\.1:\d+)\s*", msg)
        assert found, msg
        yield found[1].decode()
    finally:
        if proc.returncode is None:
            proc.terminate()
        await asyncio.wait_for(proc.wait(), 10)


@asynccontextmanager
async def workspace_lane(
    lane: str, repo: Path, state: Path
) -> AsyncGenerator[tuple[httpx.AsyncClient, ClientConnection]]:
    server = (
        python_server(repo, state)
        if lane == "python"
        else rust_server(await daemon_binary(), repo, state)
    )
    async with server as origin:
        base = f"{origin}/api/workspaces/{compute_workspace_id(repo)}/"
        async with (
            httpx.AsyncClient(
                base_url=base, headers={"X-Harness-Client": "desktop-ui"}, trust_env=False
            ) as client,
            connect(
                origin.replace("http:", "ws:") + "/ws/events",
                origin=Origin("http://localhost:5173"),
                proxy=None,
            ) as ws,
        ):
            yield client, ws
