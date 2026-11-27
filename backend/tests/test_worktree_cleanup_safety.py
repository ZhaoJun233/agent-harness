from __future__ import annotations

import asyncio
import os
import shutil
from collections.abc import Callable, Coroutine
from pathlib import Path

import pytest
from tests.worktree_fixtures import init_repo, link_dir

import core.worktree as wt_mod
from core.env_manifest import manifest_path, record_teardown_oid
from core.git_ops import run_git
from core.runtime import WorkspaceRuntime
from core.task_executor import TaskExecContext, execute_claimed_task
from core.worktree import WorktreeManager
from core.worktree_env import remove_env_manifest
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, HarnessError
from models.requests import CreateTaskRequest, RetryTaskRequest, TaskPatch
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus


@pytest.mark.parametrize("action", ["create", "remove"])
async def test_offline_locked_registration_keeps_ref(tmp_path: Path, action: str) -> None:
    await init_repo(tmp_path)
    manager = WorktreeManager(tmp_path)
    wt = await manager.create_worktree("offline")
    path = Path(wt.worktree_path)
    await run_git(tmp_path, ("worktree", "lock", str(path)))
    await asyncio.to_thread(path.rename, tmp_path / "offline-volume")
    with pytest.raises(HarnessError) as exc:
        if action == "create":
            await manager.create_worktree("offline")
        else:
            await manager.remove_worktree("offline")
    assert exc.value.status_code == HTTP_CONFLICT
    _, oid, _ = await run_git(tmp_path, ("rev-parse", "refs/heads/harness/offline"))
    assert oid.strip() == wt.base_commit
    _, listing, _ = await run_git(tmp_path, ("worktree", "list", "--porcelain"))
    assert "locked" in listing


@pytest.mark.parametrize("locked", [True, False])
async def test_user_junction_and_target_survive_refused_removal(
    tmp_path: Path, locked: bool
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    manager = WorktreeManager(repo)
    path = Path((await manager.create_worktree("linked")).worktree_path)
    target = tmp_path / "user-dir"
    await asyncio.to_thread(target.mkdir)
    sentinel = target / "keep.txt"
    await asyncio.to_thread(sentinel.write_bytes, b"untouched")
    await link_dir(path / "user-link", target)
    if locked:
        await run_git(repo, ("worktree", "lock", str(path)))
    with pytest.raises(HarnessError) as exc:
        await manager.remove_worktree("linked")
    assert exc.value.status_code == HTTP_CONFLICT
    assert await asyncio.to_thread((path / "user-link").samefile, target)
    assert await asyncio.to_thread(sentinel.read_bytes) == b"untouched"


async def test_committed_symlinks_and_internal_pointers_allow_teardown_and_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ext_file = tmp_path / "ext.txt"
    await asyncio.to_thread(ext_file.write_bytes, b"keep-ext")
    repo = tmp_path / "repo"
    await init_repo(repo)
    try:
        await asyncio.to_thread(os.symlink, "README.md", repo / "readme_link")
        await asyncio.to_thread(os.symlink, str(ext_file), repo / "ext_link")
    except OSError:
        pytest.skip("OS does not permit unprivileged symlink creation")
    await run_git(repo, ("config", "core.symlinks", "true"))
    await run_git(repo, ("-c", "core.symlinks=true", "add", "readme_link", "ext_link"))
    await run_git(repo, ("commit", "-m", "add symlinks"))

    manager = WorktreeManager(repo)

    async def _fail_graft(*_args: object) -> None:
        raise OSError("synthetic graft failure")

    with monkeypatch.context() as mp:
        mp.setattr(wt_mod, "graft_worktree_env", _fail_graft)
        with pytest.raises(OSError):
            await manager.create_worktree("sym-rb")
    assert not await asyncio.to_thread(os.path.lexists, repo / ".harness" / "worktrees" / "sym-rb")
    assert await asyncio.to_thread(ext_file.read_bytes) == b"keep-ext"

    wt = await manager.create_worktree("sym-wt")
    wt_path = Path(wt.worktree_path)
    await asyncio.to_thread((wt_path / "sub").mkdir)
    await link_dir(wt_path / "internal-link", wt_path / "sub")
    assert await manager.remove_worktree("sym-wt") is True
    assert not await asyncio.to_thread(os.path.lexists, wt_path)
    assert await asyncio.to_thread(ext_file.read_bytes) == b"keep-ext"

    wt_dirty = await manager.create_worktree("sym-dirty")
    dirty_link = Path(wt_dirty.worktree_path) / "ext_link"
    other_ext = tmp_path / "other.txt"
    await asyncio.to_thread(other_ext.write_bytes, b"other")
    await asyncio.to_thread(dirty_link.unlink)
    await asyncio.to_thread(os.symlink, str(other_ext), dirty_link)
    with pytest.raises(HarnessError) as exc:
        await manager.remove_worktree("sym-dirty")
    assert exc.value.status_code == HTTP_CONFLICT


async def test_dangling_grafted_node_modules_teardown_succeeds(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    nm_pkg = repo / "node_modules" / "pkg"
    await asyncio.to_thread(nm_pkg.mkdir, parents=True)
    await asyncio.to_thread((nm_pkg / "index.js").write_text, "1\n", encoding="utf-8")

    manager = WorktreeManager(repo)
    wt1 = await manager.create_worktree("nm-tracked")
    wt2 = await manager.create_worktree("nm-fallback")
    await asyncio.to_thread(manifest_path(repo, "nm-fallback").unlink)
    await record_teardown_oid(repo, "nm-fallback", wt2.base_commit)
    await asyncio.to_thread(shutil.rmtree, repo / "node_modules")

    assert await manager.remove_worktree("nm-tracked") is True
    assert await manager.remove_worktree("nm-fallback") is True
    assert not await asyncio.to_thread(os.path.lexists, Path(wt1.worktree_path))
    assert not await asyncio.to_thread(os.path.lexists, Path(wt2.worktree_path))


async def test_cancelled_board_ops_reconcile_removed_worktree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await init_repo(tmp_path)
    rt = WorkspaceRuntime(tmp_path)
    await rt.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    try:
        t1 = await rt.board.create_task(CreateTaskRequest(title="del", prompt="p"))
        t2 = await rt.board.create_task(CreateTaskRequest(title="retry", prompt="p"))
        async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as db:
            for t in (t1, t2):
                wt = await rt.worktree.create_worktree(t.task_id)
                patch = TaskPatch(
                    status=TaskStatus.FAILED, worktree_id=t.task_id, worktree_path=wt.worktree_path
                )
                await db.update_task(t.task_id, patch)

        async def _hold_manifest(repo_root: Path, worktree_id: str) -> None:
            entered.set()
            await release.wait()
            await remove_env_manifest(repo_root, worktree_id)

        monkeypatch.setattr(wt_mod, "remove_env_manifest", _hold_manifest)
        ops: tuple[tuple[str, Callable[[], Coroutine[object, object, object]]], ...] = (
            (t1.task_id, lambda: rt.board.delete_task(t1.task_id)),
            (t2.task_id, lambda: rt.board.retry_task(t2.task_id, RetryTaskRequest())),
        )
        for tid, op in ops:
            entered.clear()
            release.clear()
            call = asyncio.create_task(op())
            await asyncio.wait_for(entered.wait(), 10)
            call.cancel()
            await asyncio.sleep(0)
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await call
            row = next(item for item in await rt.board.list_tasks() if item.task_id == tid)
            assert row.worktree_id is None and row.worktree_path is None
        retried = await rt.board.retry_task(t2.task_id, RetryTaskRequest())
        assert retried.status == TaskStatus.PENDING
    finally:
        release.set()
        await rt.shutdown()


async def test_cancelled_create_with_locked_ref_preserves_cancelled_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await init_repo(tmp_path)
    rt = WorkspaceRuntime(tmp_path)
    await rt.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    try:
        task = await rt.board.create_task(CreateTaskRequest(title="cancel-lock", prompt="p"))
        tid = task.task_id
        lock = tmp_path / ".git" / "refs" / "heads" / "harness" / f"{tid}.lock"

        async def _hold_graft(
            *_args: object,
        ) -> tuple[str, ...]:
            await asyncio.to_thread(lock.touch)
            entered.set()
            await release.wait()
            return ()

        async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as db:
            claimed = await db.claim_next_task("agent-1")
            assert claimed and claimed.task_id == tid
            monkeypatch.setattr(wt_mod, "graft_worktree_env", _hold_graft)
            ctx = TaskExecContext(
                db=db,
                worktrees=rt.worktree,
                events=rt.events,
                policy=rt.policy,
                hub=rt.terminal_hub,
                api_port=18420,
                register_runner=lambda _a, _r, _e: None,
                update_slot=lambda _s: asyncio.sleep(0),
            )
            cfg = OrchestratorConfig(preset_id=CliPresetId.CUSTOM, custom_cmd="git --version")
            exec_task = asyncio.create_task(execute_claimed_task(ctx, "agent-1", claimed, cfg))
            await asyncio.wait_for(entered.wait(), 10)
            exec_task.cancel()
            await asyncio.sleep(0)
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await exec_task
            assert (await rt.board.list_tasks())[0].status == TaskStatus.FAILED
            with pytest.raises(HarnessError) as exc:
                await rt.board.retry_task(tid, RetryTaskRequest())
            assert exc.value.status_code == HTTP_CONFLICT
            await asyncio.to_thread(lock.unlink)
            assert (await rt.board.retry_task(tid, RetryTaskRequest())).status == TaskStatus.PENDING
    finally:
        release.set()
        await rt.shutdown()
