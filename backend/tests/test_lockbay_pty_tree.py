"""Observe real OS PIDs after the four ways a terminal can lose its owner."""

import asyncio
import os
import sys
from pathlib import Path

import httpx
import pytest
from main import is_parent_alive_sync
from tests.lockbay_servers import daemon_binary
from tests.lockbay_terminal import slot
from tests.worktree_fixtures import init_repo

from core.open_workspaces_store import compute_workspace_id

TREE = """\
import asyncio, os, sys
from pathlib import Path
async def main():
    role = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    Path(f'child{role}.pid').write_text(str(os.getpid()))
    if role < 2:
        opts = dict(start_new_session=True) if os.name != 'nt' else {}
        await asyncio.create_subprocess_exec(sys.executable, __file__, str(role+1), **opts)
    if role == 0:
        while not Path('finish').exists(): await asyncio.sleep(0.02)
    else: await asyncio.sleep(60)
asyncio.run(main())
"""


async def pids(repo: Path) -> list[int]:
    async with asyncio.timeout(15):
        while True:
            files = [repo / f"child{i}.pid" for i in range(3)]
            if all(p.exists() and p.stat().st_size for p in files):
                return [int(p.read_text()) for p in files]
            await asyncio.sleep(0.03)


async def assert_reaped(children: list[int]) -> None:
    async with asyncio.timeout(6):
        while True:
            if not any(is_parent_alive_sync(pid) for pid in children):
                break
            await asyncio.sleep(0.03)
    if sys.platform == "linux":
        for pid in children:
            assert not await asyncio.to_thread(Path(f"/proc/{pid}").exists), "unreaped zombie"


@pytest.mark.parametrize("cause", ["kill", "leader", "parent", "crash"])
async def test_native_pty_reaps_descendants(
    tmp_path: Path, cause: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    (repo / "tree.py").write_text(TREE, encoding="ascii")
    monkeypatch.setenv(
        "PATH", os.pathsep.join((str(Path(sys.executable).parent), os.environ["PATH"]))
    )
    binary = await daemon_binary()
    owner = await asyncio.create_subprocess_exec(
        sys.executable, "-c", "import sys; sys.stdin.read(1)", stdin=asyncio.subprocess.PIPE
    )
    daemon = await asyncio.create_subprocess_exec(
        binary,
        "--workspace",
        str(repo),
        "--port",
        "0",
        "--data-dir",
        str(tmp_path / "state"),
        "--ephemeral-parent-pid",
        str(owner.pid),
        "--allow-dev-origin",
        "--compat-no-auth",
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        assert daemon.stderr and owner.stdin
        banner = await asyncio.wait_for(daemon.stderr.readline(), 15)
        assert banner.startswith(b"lockbayd listening on http://127.0.0.1:")
        url = banner.decode().split()[-1] + f"/api/workspaces/{compute_workspace_id(repo)}/"
        async with httpx.AsyncClient(
            base_url=url, headers={"X-Harness-Client": "desktop-ui"}, trust_env=False
        ) as c:
            req = {"preset_id": "custom", "custom_cmd": "python -u tree.py", "use_worktree": False}
            assert (await c.post("agents/agent-1/start", json=req)).status_code == 200
            children = await pids(repo)
            assert len(set(children)) == 3 and all(is_parent_alive_sync(pid) for pid in children)
            if cause == "kill":
                assert (await c.post("agents/agent-1/kill")).json()["killed"] is True
            elif cause == "leader":
                (repo / "finish").touch()
                await slot(c, "IDLE")
            elif cause == "parent":
                owner.stdin.close()
                await asyncio.wait_for(owner.wait(), 5)
                assert await asyncio.wait_for(daemon.wait(), 8) == 0
            else:
                daemon.kill()
                await asyncio.wait_for(daemon.wait(), 5)
            await assert_reaped(children)
    finally:
        for child in (daemon, owner):
            if child.returncode is None:
                child.kill()
            await asyncio.wait_for(child.wait(), 8)
