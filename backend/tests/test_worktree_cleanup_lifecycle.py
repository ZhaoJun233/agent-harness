from __future__ import annotations

import asyncio
from collections.abc import Sequence
from pathlib import Path

import pytest
from tests.worktree_fixtures import init_repo

from core.git_ops import run_git
from core.runtime import WorkspaceRuntime
from core.task_executor import TaskExecContext, execute_claimed_task
from core.task_logger import append_task_log
from core.worktree_create import RefQueryResult, await_uninterruptible
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, HarnessError
from models.requests import CreateTaskRequest, RetryTaskRequest, TaskPatch
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus


async def test_failed_create_recovers_after_real_ref_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await init_repo(tmp_path)
    rt = WorkspaceRuntime(tmp_path)
    await rt.startup()
    try:
        task = await rt.board.create_task(CreateTaskRequest(title="retry", prompt="fixture"))
        tid = task.task_id
        lock = tmp_path / ".git" / "refs" / "heads" / "harness" / f"{tid}.lock"

        async def fail_graft(*_args: object) -> None:
            await asyncio.to_thread(lock.touch)
            raise OSError("synthetic graft failure")

        with monkeypatch.context() as mp:
            mp.setattr("core.worktree.graft_worktree_env", fail_graft)
            with pytest.raises(HarnessError):
                await rt.worktree.create_worktree(tid)
        async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as db:
            await db.update_task(tid, TaskPatch(status=TaskStatus.FAILED))
            with pytest.raises(HarnessError) as exc:
                await rt.board.retry_task(tid, RetryTaskRequest())
            assert exc.value.status_code == HTTP_CONFLICT
            assert await db.claim_next_task("agent-1") is None
            await append_task_log(tmp_path, tid, "preserve this log")

            async def unknown(*_args: object) -> RefQueryResult:
                return RefQueryResult(state="error", detail="unreadable ref")

            with monkeypatch.context() as mp:
                mp.setattr("core.worktree_ownership.query_ref_state", unknown)
                for op in (rt.board.retry_task(tid, RetryTaskRequest()), rt.board.delete_task(tid)):
                    with pytest.raises(HarnessError) as error:
                        await op
                    assert error.value.status_code == HTTP_CONFLICT
            assert (await rt.board.list_tasks())[0].status == TaskStatus.FAILED
            assert "preserve this log" in (await rt.board.get_task_log(tid)).log
            await asyncio.to_thread(lock.unlink)
            assert (await rt.board.retry_task(tid, RetryTaskRequest())).status == TaskStatus.PENDING
            claimed = await db.claim_next_task("agent-1")
            assert claimed and claimed.task_id == tid
            assert (await rt.worktree.create_worktree(tid)).worktree_id == tid
    finally:
        await rt.shutdown()


async def test_cancelled_removal_finishes_reconciliation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await init_repo(tmp_path)
    rt = WorkspaceRuntime(tmp_path)
    await rt.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    try:
        task = await rt.board.create_task(CreateTaskRequest(title="remove", prompt="fixture"))
        tid = task.task_id
        wt = await rt.worktree.create_worktree(tid)
        async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as db:
            await db.update_task(tid, TaskPatch(worktree_id=tid, worktree_path=wt.worktree_path))
        update = BlackboardDB.update_task

        async def hold(db: BlackboardDB, tid: str, patch: TaskPatch) -> object:
            entered.set()
            await release.wait()
            return await update(db, tid, patch)

        monkeypatch.setattr(BlackboardDB, "update_task", hold)
        removal = asyncio.create_task(rt.worktree_ops.remove_worktree(tid))
        await asyncio.wait_for(entered.wait(), 10)
        removal.cancel()
        await asyncio.sleep(0)
        removal.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await removal
        row = (await rt.board.list_tasks())[0]
        assert row.worktree_id is None and row.worktree_path is None
    finally:
        release.set()
        await rt.shutdown()


async def test_cleanup_error_is_not_hidden_by_cancellation() -> None:
    entered, release = asyncio.Event(), asyncio.Event()

    async def fail() -> None:
        entered.set()
        await release.wait()
        raise OSError("cleanup failed")

    task = asyncio.create_task(await_uninterruptible(fail()))
    await entered.wait()
    task.cancel()
    release.set()
    with pytest.raises(OSError, match="cleanup failed"):
        await task


async def test_second_cancel_during_rollback_still_settles_claim(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await init_repo(tmp_path)
    rt = WorkspaceRuntime(tmp_path)
    await rt.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    try:
        task = await rt.board.create_task(CreateTaskRequest(title="interrupted", prompt="fixture"))
        async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as db:
            claimed = await db.claim_next_task("agent-1")
            assert claimed and claimed.task_id == task.task_id
            update = db.update_task

            async def interrupt(tid: str, patch: TaskPatch) -> object:
                if patch.worktree_id:
                    raise asyncio.CancelledError
                return await update(tid, patch)

            async def hold_git(
                cwd: Path, args: Sequence[str], check: bool = True
            ) -> tuple[int, str, str]:
                if args[:2] == ("worktree", "remove"):
                    entered.set()
                    await release.wait()
                return await run_git(cwd, args, check)

            monkeypatch.setattr(db, "update_task", interrupt)
            monkeypatch.setattr("core.worktree.run_git", hold_git)
            ctx = TaskExecContext(
                db=db,
                worktrees=rt.worktree,
                events=rt.events,
                policy=rt.policy,
                hub=rt.terminal_hub,
                api_port=18420,
                register_runner=lambda _agent, _runner, _expected: None,
                update_slot=lambda _: asyncio.sleep(0),
            )
            cfg = OrchestratorConfig(preset_id=CliPresetId.CUSTOM, custom_cmd="git --version")
            execution = asyncio.create_task(execute_claimed_task(ctx, "agent-1", claimed, cfg))
            await asyncio.wait_for(entered.wait(), 10)
            execution.cancel()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await execution
            assert (await rt.board.list_tasks())[0].status == TaskStatus.FAILED
    finally:
        release.set()
        await rt.shutdown()
