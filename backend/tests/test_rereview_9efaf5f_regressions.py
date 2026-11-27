"""复审 9efaf5f R1-R4 非破坏性回归测试。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

import core.runtime as runtime_mod
import core.worktree as wt_module
from core.git_ops import create_snapshot_commit, run_git
from core.runtime import WorkspaceRuntime
from core.task_executor import TaskExecContext, execute_claimed_task
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, RetryTaskRequest, TaskPatch
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus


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


async def test_r1_cancelled_removal_blocks_dependent_until_cleanup_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    entered, release, done = asyncio.Event(), asyncio.Event(), asyncio.Event()
    removal: asyncio.Task[object] | None = None

    async def _hold_teardown(*_args: object) -> None:
        entered.set()
        try:
            await release.wait()
        finally:
            done.set()

    try:
        parent = await rt.board.create_task(CreateTaskRequest(title="parent", prompt="p"))
        wt = await rt.worktree.create_worktree(parent.task_id)
        wt_dir = Path(wt.worktree_path)
        await asyncio.to_thread(_write_sync, wt_dir / "feat.txt", "feat\n")
        snap = await create_snapshot_commit(wt_dir, "done", wt.grafted_paths)
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                parent.task_id,
                TaskPatch(
                    status=TaskStatus.COMPLETED,
                    worktree_id=wt.worktree_id,
                    worktree_path=wt.worktree_path,
                    base_commit=wt.base_commit,
                    snapshot_commit=snap,
                ),
            )
        monkeypatch.setattr(rt.worktree, "_execute_teardown", _hold_teardown)
        removal = asyncio.create_task(rt.worktree_ops.remove_worktree(parent.task_id))
        await asyncio.wait_for(entered.wait(), 10)
        removal.cancel()
        await asyncio.sleep(0.05)
        assert not done.is_set()
        with pytest.raises(HarnessError) as exc:
            await rt.board.create_task(
                CreateTaskRequest(title="child", prompt="p", depends_on=(parent.task_id,))
            )
        assert exc.value.code == ErrorCode.CONFLICT
        release.set()
        await asyncio.gather(removal, return_exceptions=True)
        assert done.is_set()
    finally:
        release.set()
        if removal is not None:
            await asyncio.gather(removal, return_exceptions=True)
        await rt.shutdown()


async def test_r2_cancelled_task_is_retryable_even_when_rollback_ref_delete_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        task = await rt.board.create_task(CreateTaskRequest(title="parent", prompt="p"))
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            claimed = await db.claim_next_task("agent-1")
            assert claimed is not None and claimed.task_id == task.task_id
            orig_update, orig_git = db.update_task, wt_module.run_git

            async def _cancel_reg(
                tid: str, patch: TaskPatch, expected_status: TaskStatus | None = None
            ) -> object:
                if patch.worktree_id:
                    raise asyncio.CancelledError
                return await orig_update(tid, patch, expected_status=expected_status)

            async def _fail_update_ref(
                cwd: Path, args: tuple[str, ...], check: bool = True
            ) -> tuple[int, str, str]:
                if args[:2] == ("update-ref", "-d"):
                    return 1, "", "synthetic ref lock"
                return await orig_git(cwd, args, check=check)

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
                mp.setattr(db, "update_task", _cancel_reg)
                mp.setattr(wt_module, "run_git", _fail_update_ref)
                with pytest.raises(asyncio.CancelledError):
                    cfg = OrchestratorConfig(
                        preset_id=CliPresetId.CUSTOM, custom_cmd="git --version"
                    )
                    await execute_claimed_task(ctx, "agent-1", claimed, cfg)
        row = (await rt.board.list_tasks())[0]
        assert row.status == TaskStatus.FAILED
        retried = await rt.board.retry_task(task.task_id, RetryTaskRequest())
        assert retried.status == TaskStatus.PENDING and retried.worktree_id is None
    finally:
        await rt.shutdown()


async def test_r3_switch_response_preserves_newer_same_workspace_merge_head(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    a, b = tmp_path / "A", tmp_path / "B"
    await _init_repo(a)
    await _init_repo(b)
    wt = await WorktreeManager(b).create_worktree("prepared")
    await asyncio.to_thread(_write_sync, Path(wt.worktree_path) / "ordinary.txt", "review\n")
    rt = WorkspaceRuntime(a)
    await rt.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    orig_record = runtime_mod.record_recent_workspace
    heads: list[str | None] = []

    async def _pause(store: Path | None, root_str: str, items: list[str], limit: int) -> list[str]:
        if Path(root_str) == b:
            entered.set()
            await release.wait()
        return await orig_record(store, root_str, items, limit)

    async def _collect(raw: str) -> None:
        ev = json.loads(raw)
        if ev["type"] == "workspace_changed":
            heads.append(ev["payload"]["head_commit"])

    monkeypatch.setattr(runtime_mod, "record_recent_workspace", _pause)
    unsub = rt.events.subscribe(_collect)
    pending = asyncio.create_task(rt.switch_workspace(b))
    try:
        await asyncio.wait_for(entered.wait(), 10)
        merged = await rt.worktree_ops.merge_worktree("prepared")
        assert merged.merged and heads == [merged.merge_commit]
        release.set()
        resp = await pending
        _, actual_head, _ = await run_git(b, ("rev-parse", "HEAD"))
        assert heads[-1] == resp.head_commit == actual_head.strip()
    finally:
        release.set()
        await asyncio.gather(pending, return_exceptions=True)
        unsub()
        await rt.shutdown()


@pytest.mark.parametrize("method", ["merge", "cherry-pick"])
async def test_r4_mainline_identical_content_allowed_while_intermediate_and_ours_rejected(
    tmp_path: Path, method: str
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    mgr = WorktreeManager(repo)
    wt = await mgr.create_worktree("feature")
    work = Path(wt.worktree_path)
    await asyncio.to_thread(_write_sync, work / "ordinary.txt", "ordinary\n")
    await run_git(work, ("add", "ordinary.txt"))
    await run_git(work, ("commit", "-m", "feature"))
    await asyncio.to_thread(_write_sync, repo / ".env.review", "UNIT_TEST_ONLY=1\n")
    await run_git(repo, ("add", ".env.review"))
    await run_git(repo, ("commit", "-m", "mainline fixture"))
    await run_git(work, (method, "main"))
    assert (await mgr.merge_worktree("feature")).merged is True

    wt_leak = await mgr.create_worktree("leak-hist")
    leak_dir = Path(wt_leak.worktree_path)
    await asyncio.to_thread(_write_sync, leak_dir / ".env.review", "LEAKED_SECRET=999\n")
    await run_git(leak_dir, ("add", "-f", ".env.review"))
    await run_git(leak_dir, ("commit", "-m", "intermediate secret"))
    await run_git(leak_dir, ("checkout", "main", "--", ".env.review"))
    await run_git(leak_dir, ("commit", "-m", "revert to mainline blob"))
    with pytest.raises(HarnessError) as leak_exc:
        await mgr.merge_worktree("leak-hist")
    assert leak_exc.value.code == ErrorCode.CONFLICT

    await run_git(repo, ("rm", ".env.review"))
    await run_git(repo, ("commit", "-m", "remove env from main"))
    wt_ours = await mgr.create_worktree("ours-resurrect")
    ours_dir = Path(wt_ours.worktree_path)
    await asyncio.to_thread(_write_sync, ours_dir / ".env.review", "UNIT_TEST_ONLY=1\n")
    await run_git(ours_dir, ("add", "-f", ".env.review"))
    await run_git(ours_dir, ("commit", "-m", "reintroduce old secret"))
    await run_git(ours_dir, ("merge", "-s", "ours", "-m", "hide behind ours", "main"))
    with pytest.raises(HarnessError) as ours_exc:
        await mgr.merge_worktree("ours-resurrect")
    assert ours_exc.value.code == ErrorCode.CONFLICT
