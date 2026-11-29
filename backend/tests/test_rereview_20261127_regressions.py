"""复审 20261127 R1-R3 隔离区所有权边界、混合合并依赖链与切仓事件一致性回归测试。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

import core.runtime as runtime_module
from core.exec_gate import resolve_task_base_ref
from core.git_ops import create_snapshot_commit, run_git
from core.runtime import WorkspaceRuntime
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import TaskStatus


def _write_sync(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _mkdir_sync(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(_write_sync, repo / "README.md", "base\n")
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))


async def test_r1_stale_manifest_never_deletes_relocated_or_unregistered_dir(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt_move = await rt.worktree.create_worktree("wt-move")
        moved_dest = tmp_path / "relocated-wt"
        await run_git(repo, ("worktree", "move", wt_move.worktree_path, str(moved_dest)))
        _, move_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/wt-move"))
        unrelated = Path(wt_move.worktree_path)
        await asyncio.to_thread(_write_sync, unrelated / ".env", "KEEP=1\n")
        await asyncio.to_thread(_write_sync, unrelated / "user.txt", "do-not-delete\n")
        move_manifest = repo / ".harness" / "env-links" / "wt-move.json"
        assert await asyncio.to_thread(move_manifest.is_file)

        with pytest.raises(HarnessError) as exc_a:
            await rt.worktree.remove_worktree("wt-move")
        assert exc_a.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread((unrelated / "user.txt").is_file)
        assert await asyncio.to_thread((unrelated / ".env").is_file)
        assert await asyncio.to_thread(move_manifest.is_file)
        assert await asyncio.to_thread(moved_dest.is_dir)
        _, after_move_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/wt-move"))
        assert after_move_sha.strip() == move_sha.strip()

        wt_gone = await rt.worktree.create_worktree("wt-gone")
        _, gone_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/wt-gone"))
        await run_git(repo, ("worktree", "remove", "--force", wt_gone.worktree_path))
        decoy = Path(wt_gone.worktree_path)
        await asyncio.to_thread(_write_sync, decoy / "keep.txt", "important\n")
        gone_manifest = repo / ".harness" / "env-links" / "wt-gone.json"

        with pytest.raises(HarnessError) as exc_b:
            await rt.worktree.remove_worktree("wt-gone")
        assert exc_b.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread((decoy / "keep.txt").is_file)
        assert await asyncio.to_thread(gone_manifest.is_file)
        _, after_gone_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/wt-gone"))
        assert after_gone_sha.strip() == gone_sha.strip()

        wt_other = await rt.worktree.create_worktree("wt-other")
        wt_other_dir = Path(wt_other.worktree_path)
        await run_git(wt_other_dir, ("checkout", "-b", "other-branch"))
        with pytest.raises(HarnessError) as exc_c:
            await rt.worktree.remove_worktree("wt-other")
        assert exc_c.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread(wt_other_dir.is_dir)
        other_manifest = repo / ".harness" / "env-links" / "wt-other.json"
        assert await asyncio.to_thread(other_manifest.is_file)
    finally:
        await rt.shutdown()


async def test_r2_merged_and_unmerged_parents_relay_while_incompatible_rejected(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:

            async def _complete(
                title: str, deps: tuple[str, ...], base: str | None
            ) -> tuple[str, str]:
                task = await rt.board.create_task(
                    CreateTaskRequest(title=title, prompt="p", depends_on=deps)
                )
                wt = await rt.worktree.create_worktree(task.task_id, base)
                wt_dir = Path(wt.worktree_path)
                await asyncio.to_thread(_write_sync, wt_dir / f"{title}.txt", f"{title}\n")
                sha = await create_snapshot_commit(wt_dir, title, wt.grafted_paths)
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
                return task.task_id, sha

            a_id, sha_a = await _complete("A", (), None)
            b_id, sha_b = await _complete("B", (a_id,), sha_a)
            assert (await rt.worktree.merge_worktree(a_id)).merged
            await rt.worktree.remove_worktree(a_id)

            c_task = await rt.board.create_task(
                CreateTaskRequest(title="C", prompt="p", depends_on=(a_id, b_id))
            )
            assert await resolve_task_base_ref(db, repo, c_task.depends_on) == sha_b

            x_id, _ = await _complete("X", (), None)
            assert (await rt.worktree.merge_worktree(x_id)).merged
            with pytest.raises(HarnessError) as conflict_exc:
                await resolve_task_base_ref(db, repo, (x_id, b_id))
            assert conflict_exc.value.code == ErrorCode.CONFLICT
    finally:
        await rt.shutdown()


async def test_r3_concurrent_workspace_switches_preserve_event_order_and_active_info(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    roots = [tmp_path / name for name in ("A", "B", "C")]
    for root in roots:
        await asyncio.to_thread(_mkdir_sync, root)
    rt = WorkspaceRuntime(roots[0], recent_store_path=tmp_path / "recent.json")
    await rt.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    original = runtime_module.record_recent_workspace
    seen: list[str] = []

    async def _slow_record(
        store: Path | None, root: str, recent: list[str], limit: int
    ) -> list[str]:
        if Path(root).name == "B":
            entered.set()
            await release.wait()
        return await original(store, root, recent, limit)

    async def _on_event(raw: str) -> None:
        event = json.loads(raw)
        if event["type"] == "workspace_changed":
            seen.append(Path(event["payload"]["repo_root"]).name)

    monkeypatch.setattr(runtime_module, "record_recent_workspace", _slow_record)
    unsub = rt.events.subscribe(_on_event)
    first = asyncio.create_task(rt.switch_workspace(roots[1]))
    second: asyncio.Task[object] | None = None
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        second = asyncio.create_task(rt.switch_workspace(roots[2]))
        await asyncio.wait_for(asyncio.shield(second), timeout=5)
        assert seen == ["C"]
        release.set()
        await asyncio.gather(first, second)
        assert seen == ["C"]
        assert rt.worktree.repo_root.name == "C"
        health = await rt.health()
        assert health.active_workspace is not None
        assert Path(health.active_workspace.repo_root).name == "C"
    finally:
        release.set()
        await asyncio.gather(*(t for t in (first, second) if t is not None), return_exceptions=True)
        unsub()
        await rt.shutdown()
