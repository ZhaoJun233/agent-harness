from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import TaskStatus


async def test_blackboard_concurrent_claim_is_atomic(tmp_path: Path) -> None:
    db_file = tmp_path / ".harness" / "blackboard.db"
    async with BlackboardDB(db_file) as db:
        created = await db.create_task(
            CreateTaskRequest(title="Single job", prompt="Echo hello", verify_cmd="pytest")
        )
        results = await asyncio.gather(
            db.claim_next_task("agent-1"),
            db.claim_next_task("agent-2"),
            db.claim_next_task("agent-3"),
            db.claim_next_task("agent-4"),
        )
        claimed = [item for item in results if item is not None]
        assert len(claimed) == 1
        assert claimed[0].task_id == created.task_id
        assert claimed[0].status == TaskStatus.RUNNING
        assert claimed[0].attempt_count == 1


async def test_blackboard_dependency_chain_and_skip_ids(tmp_path: Path) -> None:
    db_file = tmp_path / "blackboard.db"
    async with BlackboardDB(db_file) as db:
        with pytest.raises(HarnessError) as missing_dep:
            await db.create_task(
                CreateTaskRequest(title="Bad", prompt="No parent", depends_on=("ghost-id",))
            )
        assert missing_dep.value.code == ErrorCode.VALIDATION_ERROR

        parent = await db.create_task(CreateTaskRequest(title="Step 1", prompt="Create schema"))
        child = await db.create_task(
            CreateTaskRequest(title="Step 2", prompt="Build API", depends_on=(parent.task_id,))
        )

        # 父任务未完成前，若跳过父任务，子任务不可被提前抢单
        skipped = await db.claim_next_task("agent-1", skip_task_ids=(parent.task_id,))
        assert skipped is None

        claimed_parent = await db.claim_next_task("agent-1")
        assert claimed_parent is not None and claimed_parent.task_id == parent.task_id
        assert await db.claim_next_task("agent-2") is None

        await db.update_task(parent.task_id, TaskPatch(status=TaskStatus.COMPLETED))
        claimed_child = await db.claim_next_task("agent-2")
        assert claimed_child is not None
        assert claimed_child.task_id == child.task_id
        assert claimed_child.assigned_agent_id == "agent-2"


async def test_blackboard_delete_guards_and_retry_reset(tmp_path: Path) -> None:
    db_file = tmp_path / "blackboard.db"
    async with BlackboardDB(db_file) as db:
        parent = await db.create_task(CreateTaskRequest(title="Parent", prompt="P"))
        child = await db.create_task(
            CreateTaskRequest(title="Child", prompt="C", depends_on=(parent.task_id,))
        )

        # 被未完成子任务依赖的父任务禁止删除
        with pytest.raises(HarnessError) as dep_conflict:
            await db.delete_task(parent.task_id)
        assert dep_conflict.value.status_code == HTTP_CONFLICT

        # 先删除排队中的子任务，再验证运行中父任务禁止删除
        await db.delete_task(child.task_id)
        await db.claim_next_task("agent-1")
        with pytest.raises(HarnessError) as active_conflict:
            await db.delete_task(parent.task_id)
        assert active_conflict.value.status_code == HTTP_CONFLICT

        # 失败任务重置清空 worktree_id 并重入队列，再次抢单 attempt_count 累加为 2
        await db.update_task(
            parent.task_id,
            TaskPatch(status=TaskStatus.FAILED, worktree_id="wt-old", summary_result="boom"),
        )
        reset = await db.update_task(
            parent.task_id,
            TaskPatch(
                prompt="Updated prompt",
                status=TaskStatus.PENDING,
                assigned_agent_id=None,
                worktree_id=None,
                summary_result=None,
            ),
        )
        assert reset.worktree_id is None
        assert reset.prompt == "Updated prompt"

        reclaimed = await db.claim_next_task("agent-2")
        assert reclaimed is not None
        assert reclaimed.attempt_count == 2
        await db.update_task(parent.task_id, TaskPatch(status=TaskStatus.FAILED))
        await db.delete_task(parent.task_id)
        assert await db.list_tasks() == []
