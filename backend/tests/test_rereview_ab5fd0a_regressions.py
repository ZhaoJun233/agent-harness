"""复审 ab5fd0a A1-A4 与 B1/B2/B5 非破坏性回归测试。"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest

import core.worktree as wt_module
from core.git_ops import run_git
from core.runtime import WorkspaceRuntime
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


async def _link_dir(link_path: Path, target_dir: Path) -> None:
    if os.name == "nt":
        proc = await asyncio.create_subprocess_exec(
            "cmd",
            "/c",
            "mklink",
            "/J",
            str(link_path),
            str(target_dir),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        await proc.communicate()
        assert proc.returncode == 0
    else:
        await asyncio.to_thread(os.symlink, str(target_dir), str(link_path), True)


async def test_a1_redirected_worktree_alias_and_forged_backlink_rejected(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    await asyncio.to_thread(_write_sync, repo / ".env", "KEEP=1\n")
    await asyncio.to_thread(
        _write_sync, repo / "node_modules" / "pkg" / "index.js", "module.exports=1;\n"
    )
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("wt-alias")
        moved = tmp_path / "moved-wt"
        await run_git(repo, ("worktree", "move", wt.worktree_path, str(moved)))
        await _link_dir(Path(wt.worktree_path), moved)
        for op in (rt.worktree.remove_worktree("wt-alias"), rt.worktree.merge_worktree("wt-alias")):
            with pytest.raises(HarnessError) as exc:
                await op
            assert exc.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread((moved / ".env").is_file)
        assert await asyncio.to_thread((moved / "node_modules" / "pkg" / "index.js").is_file)

        wt_back = await rt.worktree.create_worktree("wt-back")
        back_file = repo / ".git" / "worktrees" / "wt-back" / "gitdir"
        await asyncio.to_thread(_write_sync, back_file, str(tmp_path / "other" / ".git") + "\n")
        with pytest.raises(HarnessError) as back_exc:
            await rt.worktree.remove_worktree("wt-back")
        assert back_exc.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread(Path(wt_back.worktree_path).is_dir)
    finally:
        await rt.shutdown()


async def test_a2_stale_manifest_preserves_recreated_branch_and_manifest(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("wt-stale")
        await run_git(repo, ("worktree", "remove", "--force", wt.worktree_path))
        await run_git(repo, ("branch", "-D", "harness/wt-stale"))
        await run_git(repo, ("branch", "harness/wt-stale"))
        manifest = repo / ".harness" / "env-links" / "wt-stale.json"
        assert await asyncio.to_thread(manifest.is_file)
        for op in (
            rt.worktree.remove_worktree("wt-stale"),
            rt.worktree.create_worktree("wt-stale"),
        ):
            with pytest.raises(HarnessError) as exc:
                await op
            assert exc.value.code == ErrorCode.CONFLICT
        code, _, _ = await run_git(
            repo, ("show-ref", "--verify", "--quiet", "refs/heads/harness/wt-stale"), check=False
        )
        assert code == 0
        assert await asyncio.to_thread(manifest.is_file)
    finally:
        await rt.shutdown()


async def test_a3_a4_backoff_remove_and_retryable_branch_delete_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        await rt.worktree.create_worktree("wt-backoff")
        original = wt_module.run_git
        rm_calls = 0

        async def _flaky_remove(
            cwd: Path, args: tuple[str, ...], check: bool = True
        ) -> tuple[int, str, str]:
            nonlocal rm_calls
            if args[:2] == ("worktree", "remove") and rm_calls < 2:
                rm_calls += 1
                return 1, "", "transient file lock"
            return await original(cwd, args, check=check)

        with monkeypatch.context() as mp:
            mp.setattr(wt_module, "run_git", _flaky_remove)
            await rt.worktree.remove_worktree("wt-backoff")
        assert rm_calls == 2

        t = await rt.board.create_task(CreateTaskRequest(title="a3", prompt="test"))
        wt = await rt.worktree.create_worktree(t.task_id)
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                t.task_id, TaskPatch(worktree_id=t.task_id, worktree_path=wt.worktree_path)
            )

        async def _fail_branch(
            cwd: Path, args: tuple[str, ...], check: bool = True
        ) -> tuple[int, str, str]:
            if args[:2] in {("branch", "-D"), ("update-ref", "-d")}:
                return 1, "", "synthetic ref lock"
            return await original(cwd, args, check=check)

        with monkeypatch.context() as mp:
            mp.setattr(wt_module, "run_git", _fail_branch)
            with pytest.raises(HarnessError) as err:
                await rt.worktree_ops.remove_worktree(t.task_id)
            assert err.value.code == ErrorCode.CONFLICT
        code, _, _ = await run_git(
            repo,
            ("show-ref", "--verify", "--quiet", f"refs/heads/harness/{t.task_id}"),
            check=False,
        )
        assert code == 0 and await asyncio.to_thread(
            (repo / ".harness" / "env-links" / f"{t.task_id}.json").is_file
        )
        assert (await rt.board.list_tasks())[0].worktree_id == t.task_id

        assert (await rt.worktree_ops.remove_worktree(t.task_id)).removed is True
        code2, _, _ = await run_git(
            repo,
            ("show-ref", "--verify", "--quiet", f"refs/heads/harness/{t.task_id}"),
            check=False,
        )
        assert code2 != 0 and not await asyncio.to_thread(
            (repo / ".harness" / "env-links" / f"{t.task_id}.json").is_file
        )
        assert (await rt.board.list_tasks())[0].worktree_id is None
        await rt.worktree.create_worktree(t.task_id)
    finally:
        await rt.shutdown()
