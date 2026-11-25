from __future__ import annotations

import asyncio
from collections.abc import Sequence
from pathlib import Path

import aiosqlite
import pytest
from pydantic import ValidationError

from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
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


async def test_blackboard_dependency_chain_and_multi_parent_gate(tmp_path: Path) -> None:
    db_file = tmp_path / "blackboard.db"
    async with BlackboardDB(db_file) as db:
        with pytest.raises(HarnessError) as missing_dep:
            await db.create_task(
                CreateTaskRequest(title="Bad", prompt="No parent", depends_on=("ghost-id",))
            )
        assert missing_dep.value.code == ErrorCode.VALIDATION_ERROR

        p1 = await db.create_task(CreateTaskRequest(title="Step 1", prompt="Create schema"))
        p2 = await db.create_task(CreateTaskRequest(title="Step 2", prompt="Create core"))
        child = await db.create_task(
            CreateTaskRequest(
                title="Step 3",
                prompt="Build API",
                depends_on=(p1.task_id, p2.task_id, p1.task_id),
            )
        )
        assert child.depends_on == (p1.task_id, p2.task_id)

        skipped = await db.claim_next_task("agent-1", skip_task_ids=(p1.task_id, p2.task_id))
        assert skipped is None

        c1 = await db.claim_next_task("agent-1")
        c2 = await db.claim_next_task("agent-2")
        assert c1 is not None and c2 is not None
        await db.update_task(p1.task_id, TaskPatch(status=TaskStatus.COMPLETED))
        assert await db.claim_next_task("agent-3") is None

        await db.update_task(p2.task_id, TaskPatch(status=TaskStatus.COMPLETED))
        claimed_child = await db.claim_next_task("agent-3")
        assert claimed_child is not None
        assert claimed_child.task_id == child.task_id
        assert claimed_child.assigned_agent_id == "agent-3"


async def test_blackboard_delete_guards_and_retry_reset(tmp_path: Path) -> None:
    db_file = tmp_path / "blackboard.db"
    async with BlackboardDB(db_file) as db:
        parent = await db.create_task(CreateTaskRequest(title="Parent", prompt="P"))
        child = await db.create_task(
            CreateTaskRequest(title="Child", prompt="C", depends_on=(parent.task_id,))
        )

        with pytest.raises(HarnessError) as dep_conflict:
            await db.delete_task(parent.task_id)
        assert dep_conflict.value.status_code == HTTP_CONFLICT

        await db.delete_task(child.task_id)
        await db.claim_next_task("agent-1")
        for active_state in (
            TaskStatus.RUNNING,
            TaskStatus.WAITING_APPROVAL,
            TaskStatus.VERIFYING,
        ):
            await db.update_task(parent.task_id, TaskPatch(status=active_state))
            with pytest.raises(HarnessError) as active_conflict:
                await db.delete_task(parent.task_id)
            assert active_conflict.value.status_code == HTTP_CONFLICT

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


async def test_blackboard_real_insert_rollback_no_dirty_read_and_patch_guards(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_file = tmp_path / "blackboard.db"
    async with BlackboardDB(db_file) as db:
        task = await db.create_task(CreateTaskRequest(title="Resilient", prompt="Run"))
        entered = asyncio.Event()
        stalled_once = False
        orig_exec = aiosqlite.Connection.execute

        def _hook_exec(
            conn_self: aiosqlite.Connection,
            sql: str,
            parameters: Sequence[object] | None = None,
        ) -> object:
            nonlocal stalled_once
            if not stalled_once and sql.startswith("INSERT INTO tasks"):
                stalled_once = True

                async def _write_then_hang() -> object:
                    cursor = await orig_exec(conn_self, sql, parameters)
                    entered.set()
                    await asyncio.sleep(10.0)
                    return cursor

                return _write_then_hang()
            return orig_exec(conn_self, sql, parameters)

        monkeypatch.setattr(aiosqlite.Connection, "execute", _hook_exec)
        bg = asyncio.create_task(
            db.create_task(CreateTaskRequest(title="UncommittedDirtyRow", prompt="Cancel me"))
        )
        await entered.wait()
        concurrent_list = asyncio.create_task(db.list_tasks())
        await asyncio.sleep(0.02)
        assert not concurrent_list.done()

        bg.cancel()
        with pytest.raises(asyncio.CancelledError):
            await bg

        tasks_after = await concurrent_list
        assert len(tasks_after) == 1
        assert tasks_after[0].title == "Resilient"

        noop_updated = await db.update_task(task.task_id, TaskPatch())
        assert noop_updated.task_id == task.task_id
        claimed = await db.claim_next_task("agent-1")
        assert claimed is not None and claimed.task_id == task.task_id

        for bad_patch in (TaskPatch(prompt=None), TaskPatch(status=None)):
            with pytest.raises(HarnessError) as null_err:
                await db.update_task(task.task_id, bad_patch)
            assert null_err.value.code == ErrorCode.VALIDATION_ERROR

        with pytest.raises(ValidationError):
            TaskPatch(title="")

        with pytest.raises(HarnessError) as missing_err:
            await db.delete_task("nonexistent")
        assert missing_err.value.status_code == HTTP_NOT_FOUND
