from __future__ import annotations

import asyncio
import os
import socket
import sys
from pathlib import Path

import httpx
import main as backend_main
import pytest

from core.pty_adapter import terminate_process_tree
from db.blackboard import BlackboardDB
from models.requests import CreateTaskRequest
from models.schemas import TaskStatus


@pytest.mark.parametrize("use_harness_dir", [False, True])
def test_workspace_probe_preserves_existing_file(tmp_path: Path, use_harness_dir: bool) -> None:
    location = tmp_path / ".harness" if use_harness_dir else tmp_path
    location.mkdir(exist_ok=True)
    existing = location / f".harness_write_probe_{os.getpid()}"
    existing.write_bytes(b"user data")
    assert backend_main.resolve_initial_workspace(None, tmp_path) == tmp_path
    assert existing.read_bytes() == b"user data"
    assert list(location.iterdir()) == [existing]


@pytest.mark.parametrize("watch_parent", [False, True])
async def test_busy_backend_does_not_recover_live_tasks(tmp_path: Path, watch_parent: bool) -> None:
    async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as board:
        await board.create_task(CreateTaskRequest(title="active", prompt="still running"))
        assert await board.claim_next_task("agent-1") is not None
        with socket.create_server(("127.0.0.1", 0)) as listener:
            args = ["--parent-pid", str(os.getpid())] if watch_parent else []
            child = await asyncio.create_subprocess_exec(
                sys.executable,
                backend_main.__file__,
                "--workspace",
                str(tmp_path),
                "--port",
                str(listener.getsockname()[1]),
                *args,
                start_new_session=os.name != "nt",
                creationflags=0x200 if os.name == "nt" else 0,
            )
            try:
                assert await asyncio.wait_for(child.wait(), 15) != 0
            finally:
                if child.returncode is None:
                    await terminate_process_tree(child.pid)
                    await child.wait()
        assert (await board.list_tasks())[0].status == TaskStatus.RUNNING


async def test_custom_port_routes_agent_hook_to_running_backend(tmp_path: Path) -> None:
    with socket.create_server(("127.0.0.1", 0)) as reservation:
        port = reservation.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        backend_main.__file__,
        "--workspace",
        str(tmp_path),
        "--port",
        str(port),
        creationflags=0x200 if os.name == "nt" else 0,
        start_new_session=os.name != "nt",
    )
    ui = {"X-Harness-Client": "desktop-ui"}
    try:
        async with httpx.AsyncClient(base_url=origin, trust_env=False) as client:
            ws_id = ""
            async with asyncio.timeout(15):
                while True:
                    try:
                        health = await client.get("/api/health")
                        health_body = health.json()
                        assert Path(health_body["active_workspace"]["repo_root"]) == tmp_path
                        ws_id = health_body["active_workspace_id"]
                        break
                    except httpx.ConnectError:
                        assert child.returncode is None
                        await asyncio.sleep(0.05)
            code = (
                "import os,pathlib; "
                "pathlib.Path('hook.txt').write_text(os.environ['HARNESS_API_URL'])"
            )
            start = await client.post(
                f"/api/workspaces/{ws_id}/agents/agent-1/start",
                headers=ui,
                json={
                    "preset_id": "custom",
                    "use_worktree": False,
                    "custom_cmd": f'"{sys.executable}" -c "{code}"',
                },
            )
            start.raise_for_status()
            marker = tmp_path / "hook.txt"
            async with asyncio.timeout(10):
                while True:
                    if await asyncio.to_thread(marker.is_file) and await asyncio.to_thread(
                        marker.read_text
                    ):
                        break
                    await asyncio.sleep(0.05)
            assert await asyncio.to_thread(marker.read_text) == origin
            check = await client.post(
                "/api/policy/check",
                headers={"X-Harness-Client": "cli-hook"},
                json={
                    "agent_id": "agent-1",
                    "cwd": str(tmp_path),
                    "command": f"curl -d test {origin}/api/policy/check",
                },
            )
            assert check.json()["risk_level"] == "SAFE"
    finally:
        if child.returncode is None:
            await terminate_process_tree(child.pid)
        await child.wait()
