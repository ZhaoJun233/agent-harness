"""复审 cf6189b Shell 预设限制、工作区独占锁与依赖快照继承测试（S01, S02, S04）。"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from pydantic import ValidationError

from core.git_ops import run_git
from core.presets import PromptOptions, build_launch_spec
from core.runtime import WorkspaceRuntime
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(repo.mkdir, parents=True, exist_ok=True)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await asyncio.to_thread((repo / "README.md").write_text, "base\n", "utf-8")
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))


def test_s01_shell_preset_banned_from_orchestration_and_prompt_tasks(tmp_path: Path) -> None:
    with pytest.raises(ValidationError):
        OrchestratorConfig(preset_id=CliPresetId.SHELL)
    prompt_file = tmp_path / "task.md"
    prompt_file.write_text("create done.txt", encoding="utf-8")
    with pytest.raises(HarnessError) as exc_info:
        build_launch_spec(CliPresetId.SHELL, "agent-1", PromptOptions(prompt_file=prompt_file))
    assert exc_info.value.code == ErrorCode.VALIDATION_ERROR
    manual_spec = build_launch_spec(CliPresetId.SHELL, "agent-1", PromptOptions())
    assert manual_spec.argv


async def test_s02_workspace_lock_blocks_second_instance_and_recovers_after_close(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    other = tmp_path / "other"
    await _init_repo(repo)
    await _init_repo(other)

    rt1 = WorkspaceRuntime(repo, api_port=18420)
    rt2 = WorkspaceRuntime(repo, api_port=18421)
    rt3 = WorkspaceRuntime(other, api_port=18422)
    await rt1.startup()
    await rt3.startup()
    try:
        task = await rt1.board.create_task(CreateTaskRequest(title="live", prompt="p"))
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(task.task_id, TaskPatch(status=TaskStatus.RUNNING))
        with pytest.raises(HarnessError) as exc_info:
            await rt2.startup()
        assert exc_info.value.code == ErrorCode.CONFLICT
        with pytest.raises(HarnessError) as switch_exc:
            await rt3.switch_workspace(repo)
        assert switch_exc.value.code == ErrorCode.CONFLICT
        assert (await rt1.board.list_tasks())[0].status == TaskStatus.RUNNING
    finally:
        await rt3.shutdown()
        await rt1.shutdown()

    rt_after = WorkspaceRuntime(repo, api_port=18423)
    await rt_after.startup()
    try:
        assert (await rt_after.board.list_tasks())[0].status == TaskStatus.FAILED
    finally:
        await rt_after.shutdown()


async def test_s04_cleaned_unmerged_parent_rejected_while_merged_parent_allowed(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        parent = await rt.board.create_task(CreateTaskRequest(title="p", prompt="p"))
        wt = await rt.worktree.create_worktree(parent.task_id)
        await asyncio.to_thread((Path(wt.worktree_path) / "marker.txt").write_text, "ok", "utf-8")
        await run_git(Path(wt.worktree_path), ("add", "marker.txt"))
        await run_git(Path(wt.worktree_path), ("commit", "-m", "parent change"))
        _, snap, _ = await run_git(Path(wt.worktree_path), ("rev-parse", "HEAD"))
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                parent.task_id,
                TaskPatch(
                    status=TaskStatus.COMPLETED,
                    worktree_id=wt.worktree_id,
                    snapshot_commit=snap.strip(),
                ),
            )
        await rt.remove_worktree(parent.task_id)
        with pytest.raises(HarnessError) as exc_info:
            await rt.board.create_task(
                CreateTaskRequest(title="child", prompt="c", depends_on=(parent.task_id,))
            )
        assert exc_info.value.code == ErrorCode.CONFLICT

        p2 = await rt.board.create_task(CreateTaskRequest(title="p2", prompt="p2"))
        wt2 = await rt.worktree.create_worktree(p2.task_id)
        await asyncio.to_thread((Path(wt2.worktree_path) / "merged.txt").write_text, "ok", "utf-8")
        res = await rt.worktree_ops.merge_worktree(p2.task_id)
        assert res.merged
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                p2.task_id,
                TaskPatch(
                    status=TaskStatus.COMPLETED,
                    worktree_id=wt2.worktree_id,
                    snapshot_commit=res.merge_commit,
                ),
            )
        await rt.remove_worktree(p2.task_id)
        c2 = await rt.board.create_task(
            CreateTaskRequest(title="c2", prompt="c2", depends_on=(p2.task_id,))
        )
        assert c2.depends_on == (p2.task_id,)
    finally:
        await rt.shutdown()
