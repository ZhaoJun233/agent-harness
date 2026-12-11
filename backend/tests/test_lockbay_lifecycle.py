import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest
from tests.lockbay_servers import daemon_binary, rust_server
from tests.test_architecture import REPO_ROOT
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus
from websockets.typing import Origin


async def test_cli_queries_real_daemon_and_denies_untrusted_browsers(tmp_path: Path) -> None:
    async with rust_server(await daemon_binary(), tmp_path, tmp_path / "data") as origin:
        full = [
            "cargo",
            "run",
            "--quiet",
            "--locked",
            "--bin",
            "lockbay",
            "--",
            "--api-url",
            origin,
        ]
        for command in ("health", "workspaces"):
            proc = await asyncio.create_subprocess_exec(
                *full,
                command,
                cwd=REPO_ROOT,
                stdout=asyncio.subprocess.PIPE,
            )
            out, _ = await asyncio.wait_for(proc.communicate(), 120)
            assert proc.returncode == 0
            payload = json.loads(out)
            assert payload["active_workspace_id"].startswith("ws-")
        async with httpx.AsyncClient(base_url=origin, trust_env=False) as client:
            assert (
                await client.get("/api/health", headers={"Host": "example.invalid"})
            ).status_code == 403
            trusted = await client.get("/api/health", headers={"Origin": "http://localhost:5173"})
            assert trusted.headers["access-control-allow-origin"] == "http://localhost:5173"
            refused = await client.get("/api/health", headers={"Origin": "null"})
            assert "access-control-allow-origin" not in refused.headers
        with pytest.raises(InvalidStatus) as rejected:
            async with connect(
                origin.replace("http:", "ws:") + "/ws/events", origin=Origin("null"), proxy=None
            ):
                pytest.fail("untrusted WebSocket connected")
        assert rejected.value.response.status_code == 403


async def test_compat_mode_is_explicit_and_ephemeral_daemon_follows_parent(tmp_path: Path) -> None:
    binary = await daemon_binary()
    data = tmp_path / "data"
    flags = ("--port", "0", "--data-dir", str(data), "--workspace", str(tmp_path))
    for extra in [
        (),
        ("--compat-no-auth",),
        ("--allow-dev-origin",),
        ("--host", "0.0.0.0", "--compat-no-auth", "--allow-dev-origin"),
    ]:
        bad = await asyncio.create_subprocess_exec(
            binary, *flags, *extra, stderr=asyncio.subprocess.PIPE
        )
        await asyncio.wait_for(bad.communicate(), 10)
        assert bad.returncode and not data.exists()
    parent = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        "import sys; sys.stdin.buffer.read(1)",
        stdin=asyncio.subprocess.PIPE,
    )
    daemon = await asyncio.create_subprocess_exec(
        binary,
        *flags,
        "--allow-dev-origin",
        "--compat-no-auth",
        "--ephemeral-parent-pid",
        str(parent.pid),
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        assert daemon.stderr and b"listening on" in await asyncio.wait_for(
            daemon.stderr.readline(), 15
        )
        assert parent.stdin
        parent.stdin.close()
        await asyncio.wait_for(parent.wait(), 5)
        assert await asyncio.wait_for(daemon.wait(), 5) == 0
    finally:
        for child in (parent, daemon):
            if child.returncode is None:
                child.kill()
            await child.wait()
