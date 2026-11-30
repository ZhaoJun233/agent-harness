import asyncio
import hashlib
import os
import sys
from pathlib import Path

import pytest
from main import is_parent_alive_sync
from tests.preview_test_helpers import init_git_repo

from core.cdp_browser import launch_windows_tree, terminate_browser_tree
from core.workspace_file_write import write_workspace_file
from core.workspace_registry import WorkspaceRegistry
from models.errors import HarnessError
from models.files import WriteWorkspaceFileRequest


async def test_distinct_roots_survive_restore_and_drain_independently(tmp_path: Path) -> None:
    a, b = tmp_path / "Stra\u00dfe", tmp_path / "Strasse"
    for repo in (a, b):
        await init_git_repo(repo)
    store = tmp_path / "recent.json"
    registry = WorkspaceRegistry(a, recent_store_path=store)
    await registry.startup()
    try:
        await registry.open_workspace(b)
    finally:
        await registry.shutdown()
    registry = WorkspaceRegistry(a, recent_store_path=store)
    await registry.startup()
    try:
        sa, sb = sorted(
            registry.sessions, key=lambda s: s.workspace_id != registry.active_workspace_id
        )
        assert sa.repo_root.samefile(a) and sb.repo_root.samefile(b)
        async with sa.drain_gate.track():
            close = asyncio.create_task(registry.close_workspace(sa.workspace_id))
            await asyncio.sleep(0)
            assert sa.drain_gate.is_draining
            await asyncio.wait_for(registry.focus_workspace(sb.workspace_id), 1)
            with pytest.raises(HarnessError) as exc:
                await close
            assert exc.value.status_code == 409
        assert not sa.drain_gate.is_draining
        async with sa.drain_gate.track():
            assert await sa.board.list_tasks() == []
        assert (await registry.close_workspace(sa.workspace_id)).closed
    finally:
        await registry.shutdown()


@pytest.mark.skipif(os.name != "nt", reason="Windows job lifetime")
async def test_job_owns_descendant_after_leader_exits(tmp_path: Path) -> None:
    ready = tmp_path / "child.pid"
    child = "import time;time.sleep(20)"
    parent = (
        "import subprocess,pathlib,sys;"
        "p=subprocess.Popen([sys.executable,'-c',sys.argv[2]]);"
        "pathlib.Path(sys.argv[1]).write_text(str(p.pid))"
    )
    proc = await launch_windows_tree((sys.executable, "-c", parent, str(ready), child))
    try:
        assert await asyncio.wait_for(proc.process.wait(), 5) == 0
        child_pid = int(await asyncio.to_thread(ready.read_text))
        assert is_parent_alive_sync(child_pid)
    finally:
        await terminate_browser_tree(proc)
    for _ in range(200):
        if not is_parent_alive_sync(child_pid):
            break
        await asyncio.sleep(0.02)
    assert not is_parent_alive_sync(child_pid)


@pytest.mark.parametrize(
    "edit_on_retry",
    [
        False,
        pytest.param(
            True, marks=pytest.mark.skipif(os.name != "nt", reason="Windows replace retry")
        ),
    ],
)
async def test_external_save_conflict_preserves_disk_and_cleans_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, edit_on_retry: bool
) -> None:
    target = tmp_path / "doc.txt"
    await asyncio.to_thread(target.write_bytes, b"original")
    fsync, replace = os.fsync, os.replace

    def flush(fd: int) -> None:
        fsync(fd)
        if not edit_on_retry:
            target.write_bytes(b"external")

    def busy(src: Path, dst: Path) -> None:
        if edit_on_retry and target.read_bytes() == b"original":
            target.write_bytes(b"external")
            raise PermissionError("file busy")
        replace(src, dst)

    monkeypatch.setattr(os, "fsync", flush)
    monkeypatch.setattr(os, "replace", busy)
    req = WriteWorkspaceFileRequest(
        path="doc.txt", content="mine", expected_etag=hashlib.sha256(b"original").hexdigest()
    )
    with pytest.raises(HarnessError) as exc:
        await write_workspace_file(tmp_path, req)
    assert exc.value.status_code == 409
    assert await asyncio.to_thread(target.read_bytes) == b"external"
    assert await asyncio.to_thread(lambda: list(tmp_path.glob(".harness-edit-*"))) == []
