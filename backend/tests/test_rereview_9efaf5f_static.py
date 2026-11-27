"""复审 9efaf5f S1-S4 静态边界非破坏性回归测试。"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Sequence
from pathlib import Path

import pytest

import core.worktree as wt_module
from core.env_manifest import manifest_path, record_teardown_oid
from core.git_ops import run_git
from core.runtime import WorkspaceRuntime
from core.worktree_ownership import RefQueryResult, query_ref_state, verify_teardown_ownership
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, TaskPatch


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


async def test_s1_missing_manifest_still_ungrafts_pointers_before_git_remove(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    await asyncio.to_thread(_write_sync, repo / "node_modules" / "pkg" / "index.js", "ok\n")
    await asyncio.to_thread(_write_sync, repo / ".env", "SECRET=1\n")
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("wt-s1")
        wt_dir = Path(wt.worktree_path)
        m_file = manifest_path(repo, "wt-s1")
        await asyncio.to_thread(m_file.unlink)
        _, oid_out, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/wt-s1"))
        await record_teardown_oid(repo, "wt-s1", oid_out.strip())
        seen_link_during_remove: list[bool] = []
        orig_git = wt_module.run_git

        async def _observe_remove(
            cwd: Path, args: tuple[str, ...], check: bool = True
        ) -> tuple[int, str, str]:
            if args[:2] == ("worktree", "remove"):
                nm = wt_dir / "node_modules"
                seen_link_during_remove.append(
                    await asyncio.to_thread(lambda: os.path.islink(nm) or os.path.isjunction(nm))
                )
            return await orig_git(cwd, args, check=check)

        monkeypatch.setattr(wt_module, "run_git", _observe_remove)
        await rt.worktree.remove_worktree("wt-s1")
        assert seen_link_during_remove == [False]
        assert await asyncio.to_thread((repo / "node_modules" / "pkg" / "index.js").is_file)
    finally:
        await rt.shutdown()


async def test_s2_plain_replacement_dir_rejected_before_touching_disk_and_detached_head_ok(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("wt-s2")
        moved = tmp_path / "moved-s2"
        await run_git(repo, ("worktree", "move", wt.worktree_path, str(moved)))
        fake_dir = Path(wt.worktree_path)
        await asyncio.to_thread(_write_sync, fake_dir / ".env", "KEEP=1\n")
        await asyncio.to_thread(_write_sync, fake_dir / "notes.txt", "keep\n")
        for op in (rt.worktree.get_diff("wt-s2"), rt.worktree.merge_worktree("wt-s2")):
            with pytest.raises(HarnessError) as exc:
                await op
            assert exc.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread((fake_dir / ".env").is_file)
        assert await asyncio.to_thread((fake_dir / "notes.txt").is_file)

        wt_det = await rt.worktree.create_worktree("wt-detached")
        det_dir = Path(wt_det.worktree_path)
        await run_git(det_dir, ("checkout", "--detach", "HEAD"))
        await asyncio.to_thread(_write_sync, det_dir / "detached.txt", "ok\n")
        assert (await rt.worktree.merge_worktree("wt-detached")).merged is True
        await rt.worktree.remove_worktree("wt-detached")
    finally:
        await rt.shutdown()


async def test_s3_backoff_recheck_and_cas_ref_delete_reject_concurrent_advance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("wt-s3")
        wt_dir = Path(wt.worktree_path)
        await asyncio.to_thread(_write_sync, wt_dir / "c.txt", "1\n")
        await run_git(wt_dir, ("add", "c.txt"))
        await run_git(wt_dir, ("commit", "-m", "wt commit"))
        _, old_oid, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/wt-s3"))
        orig_git = wt_module.run_git
        advanced = False

        async def _advance_on_remove(
            cwd: Path, args: tuple[str, ...], check: bool = True
        ) -> tuple[int, str, str]:
            nonlocal advanced
            if args[:2] == ("worktree", "remove") and not advanced:
                advanced = True
                await asyncio.to_thread(_write_sync, repo / "main2.txt", "2\n")
                await orig_git(repo, ("add", "main2.txt"), True)
                await orig_git(repo, ("commit", "-m", "main2"), True)
                _, new_sha, _ = await orig_git(repo, ("rev-parse", "HEAD"), True)
                await orig_git(
                    repo, ("update-ref", "refs/heads/harness/wt-s3", new_sha.strip()), True
                )
                return 1, "", "transient lock"
            return await orig_git(cwd, args, check=check)

        with monkeypatch.context() as mp:
            mp.setattr(wt_module, "run_git", _advance_on_remove)
            with pytest.raises(HarnessError) as exc:
                await rt.worktree.remove_worktree("wt-s3")
            assert exc.value.code == ErrorCode.CONFLICT
        _, cur_oid, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/wt-s3"))
        assert cur_oid.strip() != old_oid.strip()
    finally:
        await rt.shutdown()


async def test_s4_git_query_error_treated_as_error_not_absent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        t = await rt.board.create_task(CreateTaskRequest(title="s4", prompt="p"))
        wt = await rt.worktree.create_worktree(t.task_id)
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                t.task_id, TaskPatch(worktree_id=t.task_id, worktree_path=wt.worktree_path)
            )
        orig_git = run_git

        async def _fail_ref_query(
            cwd: Path, args: Sequence[str], check: bool = True
        ) -> tuple[int, str, str]:
            if args[:1] == ("for-each-ref",):
                return 128, "", "fatal: cannot lock ref"
            return await orig_git(cwd, args, check=check)

        res = await query_ref_state(repo, f"refs/heads/harness/{t.task_id}", _fail_ref_query)
        assert res.state == "error"
        with pytest.raises(HarnessError) as own_exc:
            await verify_teardown_ownership(
                repo, t.task_id, Path(wt.worktree_path), _fail_ref_query
            )
        assert own_exc.value.code == ErrorCode.CONFLICT

        async def _err_query(*_a: object) -> RefQueryResult:
            return res

        monkeypatch.setattr("core.worktree_service.query_ref_state", _err_query)
        with pytest.raises(HarnessError) as svc_exc:
            await rt.worktree_ops.remove_worktree(t.task_id)
        assert svc_exc.value.code == ErrorCode.CONFLICT
        assert (await rt.board.list_tasks())[0].worktree_id == t.task_id
    finally:
        await rt.shutdown()
