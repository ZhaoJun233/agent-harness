from pathlib import Path

import pytest
from tests.lockbay_servers import workspace_lane
from tests.worktree_fixtures import init_repo

from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import TaskSpec, TaskStatus


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_mount_recovers_interrupted_tasks_once_under_the_workspace_lease(
    tmp_path: Path, lane: str
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    async with BlackboardDB(repo / ".harness/blackboard.db") as board:
        owner = await board.create_task(CreateTaskRequest(title="Interrupted", prompt="fixture"))
        keep = await board.create_task(CreateTaskRequest(title="New", prompt="untouched"))
        info = await WorktreeManager(repo).create_worktree(owner.task_id)
        await board.update_task(
            owner.task_id,
            TaskPatch(status=TaskStatus.VERIFYING, assigned_agent_id="agent-1", attempt_count=2),
        )
    async with workspace_lane(lane, repo, tmp_path / "state") as (c, _):
        tasks = {t.task_id: t for t in map(TaskSpec.model_validate, (await c.get("tasks")).json())}
        recovered = tasks[owner.task_id]
        assert recovered.status == TaskStatus.FAILED and recovered.assigned_agent_id is None
        assert (
            recovered.summary_result == "Interrupted by unexpected shutdown"
            and recovered.attempt_count == 2
        )
        assert (
            recovered.worktree_id == owner.task_id and recovered.worktree_path == info.worktree_path
        )
        assert tasks[keep.task_id] == keep
        async with BlackboardDB(repo / ".harness/blackboard.db") as board:
            await board.update_task(owner.task_id, TaskPatch(status=TaskStatus.RUNNING))
        current = [TaskSpec.model_validate(t) for t in (await c.get("tasks")).json()]
        assert next(t for t in current if t.task_id == owner.task_id).status == TaskStatus.RUNNING
