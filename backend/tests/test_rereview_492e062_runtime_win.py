"""复审 492e062 崩溃恢复、锁取消、最近工作区与实例归属测试（S02, S05, S07, S15, P3）。"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import sys
import threading
from pathlib import Path

import main as backend_main
import pytest
from httpx import ASGITransport, AsyncClient
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from tests.test_architecture import REPO_ROOT

import core.workspace_lock as locks
from api.deps import get_worktree_ops
from core.git_ops import run_git
from core.recent_store import load_recent_workspaces
from core.runtime import WorkspaceRuntime
from core.workspace_registry import WorkspaceRegistry, get_session_or_404
from core.worktree_service import WorktreeService
from db.blackboard import BlackboardDB
from models.requests import CreateTaskRequest, RetryTaskRequest
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus


def _mkdir_sync(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)


def _write_sync(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(_write_sync, repo / "README.md", "base\n")
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))


async def test_s05_crash_after_disk_worktree_before_db_recovers_and_retries(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt1 = WorkspaceRuntime(repo)
    await rt1.startup()
    try:
        task = await rt1.board.create_task(CreateTaskRequest(title="crash", prompt="p"))
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            claimed = await db.claim_next_task("agent-1")
            assert claimed is not None and claimed.task_id == task.task_id
        await rt1.worktree.create_worktree(task.task_id)
    finally:
        await rt1.shutdown()

    rt2 = WorkspaceRuntime(repo)
    await rt2.startup()
    try:
        row = (await rt2.board.list_tasks())[0]
        assert row.status == TaskStatus.FAILED
        assert row.worktree_id == task.task_id
        await rt2.board.retry_task(task.task_id, RetryTaskRequest())
        await rt2.orchestrator.start_orchestrator(
            OrchestratorConfig(
                agent_ids=("agent-1",), preset_id=CliPresetId.CUSTOM, custom_cmd="git --version"
            )
        )
        cur = (await rt2.board.list_tasks())[0]
        for _ in range(300):
            cur = (await rt2.board.list_tasks())[0]
            if cur.status in {TaskStatus.FAILED, TaskStatus.COMPLETED}:
                break
            await asyncio.sleep(0.05)
        assert cur.status == TaskStatus.COMPLETED, cur.summary_result
    finally:
        await rt2.shutdown()


async def test_s02_cancelled_lock_acquisition_releases_fd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    acquired, release, returned = threading.Event(), threading.Event(), threading.Event()
    orig_dumps = json.dumps

    def _paused_dumps(obj: object) -> str:
        text = orig_dumps(obj)
        acquired.set()
        release.wait(timeout=5)
        returned.set()
        return text

    try:
        monkeypatch.setattr(locks.json, "dumps", _paused_dumps)
        lock_task = asyncio.create_task(locks.WorkspaceLock(tmp_path, 12345).__aenter__())
        assert await asyncio.to_thread(acquired.wait, 4)
        lock_task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await lock_task
        assert await asyncio.to_thread(returned.wait, 4)
        monkeypatch.undo()
        async with locks.WorkspaceLock(tmp_path, 12346):
            pass
    finally:
        release.set()


async def test_recent_workspaces_concurrent_instances_preserve_all(tmp_path: Path) -> None:
    roots = [tmp_path / name for name in ("A", "B", "C")]
    for root in roots:
        await asyncio.to_thread(_mkdir_sync, root)
    store = tmp_path / "recent.json"
    rt_a = WorkspaceRuntime(roots[0], recent_store_path=store)
    rt_b = WorkspaceRuntime(roots[1], recent_store_path=store)
    await rt_a.startup()
    await rt_b.startup()
    try:
        await rt_a.switch_workspace(roots[2])
        saved = await load_recent_workspaces(store, 8)
        assert {Path(x).name for x in saved} == {"A", "B", "C"}
        assert Path(saved[0]).name == "C"
    finally:
        await rt_a.shutdown()
        await rt_b.shutdown()


@pytest.mark.skipif(os.name != "nt", reason="Windows suspended Job containment")
async def test_s07_windows_suspended_spawn_blocks_pre_job_descendant(tmp_path: Path) -> None:
    spec = importlib.util.spec_from_file_location("test_dev_mod", REPO_ROOT / "scripts" / "dev.py")
    assert spec is not None and spec.loader is not None
    dev = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dev)

    win_job = dev._load_sibling("win_job")
    job = win_job.create_win_job()
    try:
        with pytest.raises(RuntimeError):
            job.assign_and_resume(0)
    finally:
        job.terminate_and_close()

    ready = tmp_path / "ready"
    finished = tmp_path / "finished"
    leader = (
        "import pathlib,sys,time;"
        "pathlib.Path(sys.argv[1]).touch();"
        "time.sleep(10);"
        "pathlib.Path(sys.argv[2]).touch()"
    )
    proc, spawned_job = await dev._spawn(
        [sys.executable, "-c", leader, str(ready), str(finished)], tmp_path, os.environ
    )
    try:
        assert spawned_job is not None
        for _ in range(250):
            if await asyncio.to_thread(ready.is_file):
                break
            await asyncio.sleep(0.02)
        assert await asyncio.to_thread(ready.is_file)
        await dev._terminate_tree(proc, spawned_job)
        assert proc.returncode is not None
        assert not await asyncio.to_thread(finished.is_file)
    finally:
        await dev._terminate_tree(proc, spawned_job)


async def test_s15_ownership_headers_ws_and_narrow_dep(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    app = backend_main.create_app(repo, parent_pid=7777)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        reg: WorkspaceRegistry = app.state.registry
        ws = reg.active_workspace_id
        assert ws is not None
        sess = get_session_or_404(reg, ws)
        assert isinstance(get_worktree_ops(sess), WorktreeService)
        mismatch = {"X-Harness-Client": "desktop-ui", "X-Harness-Parent-Pid": "8888"}
        bad_post = await client.post(
            f"/api/workspaces/{ws}/tasks", json={"title": "x", "prompt": "y"}, headers=mismatch
        )
        assert bad_post.status_code == 409
        ok_list = await client.get(
            f"/api/workspaces/{ws}/tasks",
            headers={"X-Harness-Client": "desktop-ui", "X-Harness-Parent-Pid": "7777"},
        )
        assert ok_list.status_code == 200 and ok_list.json() == []

    sync_app = backend_main.create_app(repo, parent_pid=7777, allow_dev_origin=True)
    with (
        TestClient(sync_app) as tc,
        pytest.raises(WebSocketDisconnect),
        tc.websocket_connect(
            "/ws/events?parent_pid=8888", headers={"origin": "http://127.0.0.1:5173"}
        ),
    ):
        pass
