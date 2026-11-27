"""复审 492e062 Git 所有权、Evil-Merge、快照血统与删除互斥回归测试（S03, S04, S08, S10）。"""

from __future__ import annotations

import asyncio
import os
import stat
from pathlib import Path

import pytest

from core.exec_gate import resolve_task_base_ref
from core.git_ops import create_snapshot_commit, resolve_dependency_base, run_git
from core.runtime import WorkspaceRuntime
from core.task_logger import append_task_log
from core.worktree_env import ungraft_worktree_env
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import TaskStatus


def _write_sync(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


async def _init_repo(repo: Path) -> None:
    await _write_sync_async(repo / "README.md", "base\n")
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))


async def _write_sync_async(path: Path, text: str) -> None:
    await asyncio.to_thread(_write_sync, path, text)


def _chmod_sync(path: Path, mode: int) -> None:
    if path.exists():
        path.chmod(mode)


async def test_s03_unregistered_dir_and_unmanaged_branch_preserved_on_remove(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    await run_git(repo, ("checkout", "-b", "harness/agent-1"))
    await asyncio.to_thread(_write_sync, repo / "keep.txt", "branch-data\n")
    await run_git(repo, ("add", "keep.txt"))
    await run_git(repo, ("commit", "-m", "user branch"))
    _, branch_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/agent-1"))
    await run_git(repo, ("checkout", "main"))

    unmanaged_dir = repo / ".harness" / "worktrees" / "agent-1"
    await asyncio.to_thread(_write_sync, unmanaged_dir / ".env", "LOCAL=keep\n")
    await asyncio.to_thread(_write_sync, unmanaged_dir / "notes.txt", "restore-backup\n")

    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        with pytest.raises(HarnessError) as exc_info:
            await rt.worktree.remove_worktree("agent-1")
        assert exc_info.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread((unmanaged_dir / ".env").is_file)
        assert await asyncio.to_thread((unmanaged_dir / "notes.txt").is_file)
        _, after_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/agent-1"))
        assert after_sha.strip() == branch_sha.strip()
    finally:
        await rt.shutdown()


async def test_s08_evil_merge_introducing_private_env_is_rejected(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    await run_git(repo, ("checkout", "-b", "side"))
    await asyncio.to_thread(_write_sync, repo / "side.txt", "side\n")
    await run_git(repo, ("add", "side.txt"))
    await run_git(repo, ("commit", "-m", "side branch"))
    await run_git(repo, ("checkout", "main"))

    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("evil-1")
        wt_path = Path(wt.worktree_path)
        await asyncio.to_thread(_write_sync, wt_path / "feat.txt", "feat\n")
        await run_git(wt_path, ("add", "feat.txt"))
        await run_git(wt_path, ("commit", "-m", "feat"))
        await run_git(wt_path, ("merge", "--no-commit", "--no-ff", "side"))
        await asyncio.to_thread(_write_sync, wt_path / "sub" / ".env.local", "TOP_SECRET=999\n")
        await run_git(wt_path, ("add", "sub/.env.local"))
        await run_git(wt_path, ("commit", "-m", "evil merge"))

        with pytest.raises(HarnessError) as merge_exc:
            await rt.worktree.merge_worktree("evil-1")
        assert merge_exc.value.code == ErrorCode.CONFLICT
        assert "TOP_SECRET" not in merge_exc.value.message
        assert not await asyncio.to_thread((repo / "sub" / ".env.local").exists)

        with pytest.raises(HarnessError) as relay_exc:
            await resolve_dependency_base(repo, ("evil-1",))
        assert relay_exc.value.code == ErrorCode.FORBIDDEN
        assert "TOP_SECRET" not in relay_exc.value.message
    finally:
        await rt.shutdown()


async def test_s04_exact_snapshot_commit_and_missing_snapshot_rejected(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        legacy = await rt.board.create_task(CreateTaskRequest(title="legacy", prompt="p"))
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(legacy.task_id, TaskPatch(status=TaskStatus.COMPLETED))
            with pytest.raises(HarnessError) as create_exc:
                await rt.board.create_task(
                    CreateTaskRequest(title="c0", prompt="c", depends_on=(legacy.task_id,))
                )
            assert create_exc.value.code == ErrorCode.CONFLICT
            with pytest.raises(HarnessError) as exec_exc:
                await resolve_task_base_ref(db, repo, (legacy.task_id,))
            assert exec_exc.value.code == ErrorCode.VALIDATION_ERROR

        parent = await rt.board.create_task(CreateTaskRequest(title="p", prompt="p"))
        wt = await rt.worktree.create_worktree(parent.task_id)
        wt_path = Path(wt.worktree_path)
        await asyncio.to_thread(_write_sync, wt_path / "done.txt", "v1\n")
        snap_sha = await create_snapshot_commit(wt_path, "done", wt.grafted_paths)
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                parent.task_id,
                TaskPatch(
                    status=TaskStatus.COMPLETED,
                    worktree_id=wt.worktree_id,
                    worktree_path=wt.worktree_path,
                    base_commit=wt.base_commit,
                    snapshot_commit=snap_sha,
                ),
            )
            await asyncio.to_thread(_write_sync, wt_path / "extra.txt", "v2\n")
            later_sha = await create_snapshot_commit(wt_path, "later", wt.grafted_paths)
            assert later_sha != snap_sha
            child = await rt.board.create_task(
                CreateTaskRequest(title="c1", prompt="c", depends_on=(parent.task_id,))
            )
            ref = await resolve_task_base_ref(db, repo, child.depends_on)
            assert ref == snap_sha
    finally:
        await rt.shutdown()


async def test_s10_committed_delete_blocks_late_child_and_readonly_log_keeps_task(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        parent = await rt.board.create_task(CreateTaskRequest(title="p", prompt="p"))
        wt = await rt.worktree.create_worktree(parent.task_id)
        wt_path = Path(wt.worktree_path)
        await asyncio.to_thread(_write_sync, wt_path / "p.txt", "ok\n")
        snap_sha = await create_snapshot_commit(wt_path, "ok", wt.grafted_paths)
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                parent.task_id,
                TaskPatch(
                    status=TaskStatus.COMPLETED,
                    worktree_id=wt.worktree_id,
                    worktree_path=wt.worktree_path,
                    snapshot_commit=snap_sha,
                ),
            )
        entered, release = asyncio.Event(), asyncio.Event()

        async def _slow_ungraft(
            repo_dir: Path, wt_id: str, path: Path, remove_manifest: bool = False
        ) -> None:
            entered.set()
            await release.wait()
            await ungraft_worktree_env(repo_dir, wt_id, path, remove_manifest)

        monkeypatch.setattr("core.worktree.ungraft_worktree_env", _slow_ungraft)
        del_task = asyncio.create_task(rt.board.delete_task(parent.task_id))
        await asyncio.wait_for(entered.wait(), timeout=5)
        try:
            with pytest.raises(HarnessError) as child_exc:
                await rt.board.create_task(
                    CreateTaskRequest(title="late", prompt="c", depends_on=(parent.task_id,))
                )
            assert child_exc.value.code == ErrorCode.CONFLICT
        finally:
            release.set()
        res = await del_task
        assert res.deleted is True

        if os.name == "nt":
            t_ro = await rt.board.create_task(CreateTaskRequest(title="ro", prompt="p"))
            await append_task_log(repo, t_ro.task_id, "locked")
            log_file = repo / ".harness" / "logs" / f"{t_ro.task_id}.log"
            await asyncio.to_thread(_chmod_sync, log_file, stat.S_IREAD)
            try:
                with pytest.raises(HarnessError):
                    await rt.board.delete_task(t_ro.task_id)
                assert any(x.task_id == t_ro.task_id for x in await rt.board.list_tasks())
            finally:
                await asyncio.to_thread(_chmod_sync, log_file, stat.S_IWRITE)
    finally:
        await rt.shutdown()
