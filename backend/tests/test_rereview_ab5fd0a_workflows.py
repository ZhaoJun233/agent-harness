"""复审 ab5fd0a B1/B2/B5 非破坏性工作流回归测试。"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from pathlib import Path

import pytest

from core.git_ops import create_snapshot_commit, run_git
from core.runtime import WorkspaceRuntime
from core.task_executor import TaskExecContext, execute_claimed_task
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, RetryTaskRequest, TaskPatch
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus, WorkspaceInfo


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


async def test_b1_cancelled_executor_rollback_releases_removing_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        task = await rt.board.create_task(CreateTaskRequest(title="parent", prompt="test"))
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            claimed = await db.claim_next_task("agent-1")
            assert claimed is not None
            original = db.update_task

            async def _cancel_write(
                tid: str, patch: TaskPatch, expected_status: TaskStatus | None = None
            ) -> object:
                if patch.worktree_id:
                    raise asyncio.CancelledError
                return await original(tid, patch, expected_status=expected_status)

            async def _noop(_slot: object) -> None:
                return None

            def _reg(_aid: str, _r: object, _e: object = None) -> None:
                return None

            ctx = TaskExecContext(
                db=db,
                worktrees=rt.worktree,
                events=rt.events,
                policy=rt.policy,
                hub=rt.terminal_hub,
                api_port=18420,
                register_runner=_reg,
                update_slot=_noop,
            )
            with monkeypatch.context() as mp:
                mp.setattr(db, "update_task", _cancel_write)
                with pytest.raises(asyncio.CancelledError):
                    cfg = OrchestratorConfig(
                        preset_id=CliPresetId.CUSTOM, custom_cmd="git --version"
                    )
                    await execute_claimed_task(ctx, "agent-1", claimed, cfg)
            await rt.board.retry_task(task.task_id, RetryTaskRequest())
            wt = await rt.worktree.create_worktree(task.task_id)
            await asyncio.to_thread(_write_sync, Path(wt.worktree_path) / "ok.txt", "ok\n")
            sha = await create_snapshot_commit(Path(wt.worktree_path), "retry", wt.grafted_paths)
            await db.update_task(
                task.task_id,
                TaskPatch(
                    status=TaskStatus.COMPLETED,
                    worktree_id=wt.worktree_id,
                    worktree_path=wt.worktree_path,
                    base_commit=wt.base_commit,
                    snapshot_commit=sha,
                ),
            )
        child = await rt.board.create_task(
            CreateTaskRequest(title="c", prompt="p", depends_on=(task.task_id,))
        )
        assert child.depends_on == (task.task_id,)
    finally:
        await rt.shutdown()


async def test_b2_old_workspace_merge_does_not_emit_after_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    a, b = tmp_path / "A", tmp_path / "B"
    await _init_repo(a)
    await _init_repo(b)
    rt = WorkspaceRuntime(a)
    await rt.startup()
    svc = rt.worktree_ops
    entered, release = asyncio.Event(), asyncio.Event()
    refresh_attr = "_refresh_workspace"
    original: Callable[[], Awaitable[WorkspaceInfo]] = getattr(svc, refresh_attr)
    events: list[str] = []

    async def _record(raw: str) -> None:
        ev = json.loads(raw)
        if ev["type"] == "workspace_changed":
            events.append(Path(ev["payload"]["repo_root"]).name)

    async def _slow_refresh() -> WorkspaceInfo:
        entered.set()
        await release.wait()
        return await original()

    unsub, pending = rt.events.subscribe(_record), None
    try:
        wt = await rt.worktree.create_worktree("sample")
        await asyncio.to_thread(_write_sync, Path(wt.worktree_path) / "change.txt", "ok\n")
        monkeypatch.setattr(svc, "_refresh_workspace", _slow_refresh)
        pending = asyncio.create_task(svc.merge_worktree("sample"))
        await asyncio.wait_for(entered.wait(), 10)
        await asyncio.wait_for(rt.switch_workspace(b), 10)
        release.set()
        await pending
        assert events == ["B"] and rt.worktree.repo_root.name == "B"
    finally:
        release.set()
        if pending is not None:
            await asyncio.gather(pending, return_exceptions=True)
        unsub()
        await rt.shutdown()


async def test_b5_mainline_protected_path_sync_allowed_and_evil_merge_blocked(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    await asyncio.to_thread(_write_sync, repo / ".env.production", "PUBLIC_MODE=1\n")
    await run_git(repo, ("add", "-f", ".env.production"))
    await run_git(repo, ("commit", "-m", "track env on main"))
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("wt-sync")
        wt_dir = Path(wt.worktree_path)
        await asyncio.to_thread(_write_sync, wt_dir / "feat.txt", "feat\n")
        await run_git(wt_dir, ("add", "feat.txt"))
        await run_git(wt_dir, ("commit", "-m", "feat"))
        await asyncio.to_thread(_write_sync, repo / "main-up.txt", "up\n")
        await run_git(repo, ("add", "main-up.txt"))
        await run_git(repo, ("commit", "-m", "advance main"))
        await run_git(wt_dir, ("merge", "--no-ff", "-m", "sync main", "main"))
        assert (await rt.worktree.merge_worktree("wt-sync")).merged is True

        wt_evil = await rt.worktree.create_worktree("wt-evil")
        evil_dir = Path(wt_evil.worktree_path)
        await asyncio.to_thread(_write_sync, evil_dir / ".env.secret", "SECRET=1\n")
        await run_git(evil_dir, ("add", "-f", ".env.secret"))
        await run_git(evil_dir, ("commit", "-m", "add secret"))
        with pytest.raises(HarnessError) as exc:
            await rt.worktree.merge_worktree("wt-evil")
        assert exc.value.code == ErrorCode.CONFLICT
    finally:
        await rt.shutdown()
