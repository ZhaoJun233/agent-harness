"""任务看板领域服务：创建、查询、失败一键重试清理与安全删除。"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path

from core.events import EventBus
from core.policy_rules import evaluate_command
from core.task_logger import delete_task_log, read_clean_task_log
from core.worktree import WorktreeManager
from core.worktree_guards import validate_parent_inheritable
from db.blackboard import ACTIVE_STATUSES, BlackboardDB
from models.errors import HTTP_CONFLICT, HTTP_FORBIDDEN, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import (
    CreateTaskRequest,
    DeleteTaskResponse,
    RetryTaskRequest,
    TaskLogResponse,
    TaskPatch,
)
from models.schemas import RiskLevel, TaskSpec, TaskStatus
from models.ws import TaskDeletedEvent, TaskDeletedPayload, TaskUpdatedEvent


def _validate_verify_cmd(verify_cmd: str | None, repo_root: Path) -> None:
    if not verify_cmd or not verify_cmd.strip():
        return
    decision = evaluate_command(verify_cmd, repo_root, repo_root)
    if decision.risk_level == RiskLevel.BLOCKED:
        raise HarnessError(ErrorCode.FORBIDDEN, decision.reason, HTTP_FORBIDDEN)


class TaskBoardService:
    def __init__(
        self,
        db: BlackboardDB,
        worktrees: WorktreeManager,
        events: EventBus,
        get_active_worktrees: Callable[[], frozenset[str]] | None = None,
    ) -> None:
        self._db = db
        self._worktrees = worktrees
        self._events = events
        self._get_active_worktrees = get_active_worktrees
        self._op_lock = asyncio.Lock()

    async def _get_task_or_404(self, task_id: str) -> TaskSpec:
        for task in await self._db.list_tasks():
            if task.task_id == task_id:
                return task
        raise HarnessError(ErrorCode.NOT_FOUND, f"Task not found: {task_id}", HTTP_NOT_FOUND)

    async def create_task(self, req: CreateTaskRequest) -> TaskSpec:
        await asyncio.to_thread(_validate_verify_cmd, req.verify_cmd, self._worktrees.repo_root)
        if req.depends_on:
            by_id = {t.task_id: t for t in await self._db.list_tasks()}
            for dep_id in req.depends_on:
                parent = by_id.get(dep_id)
                if parent is not None and parent.status == TaskStatus.COMPLETED:
                    await validate_parent_inheritable(self._worktrees.repo_root, parent)
        created = await self._db.create_task(req)
        await self._events.publish(TaskUpdatedEvent(payload=created))
        return created

    async def list_tasks(self) -> list[TaskSpec]:
        return await self._db.list_tasks()

    async def retry_task(
        self, task_id: str, req: RetryTaskRequest, active_worktree_ids: frozenset[str] = frozenset()
    ) -> TaskSpec:
        await asyncio.to_thread(_validate_verify_cmd, req.verify_cmd, self._worktrees.repo_root)
        async with self._op_lock:
            existing = await self._get_task_or_404(task_id)
            if existing.status != TaskStatus.FAILED:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Only FAILED tasks can be retried (current: {existing.status})",
                    HTTP_CONFLICT,
                )
            busy = active_worktree_ids | (
                self._get_active_worktrees() if self._get_active_worktrees else frozenset[str]()
            )
            if existing.worktree_id and existing.worktree_id in busy:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Worktree {existing.worktree_id} is still busy",
                    HTTP_CONFLICT,
                )
            if existing.worktree_id:
                await self._worktrees.remove_worktree(existing.worktree_id)
            if "verify_cmd" in req.model_fields_set:
                next_verify = (
                    req.verify_cmd.strip() or None if isinstance(req.verify_cmd, str) else None
                )
            else:
                next_verify = existing.verify_cmd
            patch = TaskPatch(
                status=TaskStatus.PENDING,
                prompt=req.prompt if req.prompt is not None else existing.prompt,
                verify_cmd=next_verify,
                assigned_agent_id=None,
                worktree_id=None,
                worktree_path=None,
                base_commit=None,
                snapshot_commit=None,
                summary_result=None,
            )
            updated = await self._db.update_task(task_id, patch)
        await self._events.publish(TaskUpdatedEvent(payload=updated))
        return updated

    async def delete_task(
        self, task_id: str, active_worktree_ids: frozenset[str] = frozenset()
    ) -> DeleteTaskResponse:
        async with self._op_lock:
            all_tasks = await self._db.list_tasks()
            existing = next((t for t in all_tasks if t.task_id == task_id), None)
            if existing is None:
                msg = f"Task not found: {task_id}"
                raise HarnessError(ErrorCode.NOT_FOUND, msg, HTTP_NOT_FOUND)
            if existing.status in ACTIVE_STATUSES:
                raise HarnessError(
                    ErrorCode.CONFLICT, f"Cannot delete active task {task_id}", HTTP_CONFLICT
                )
            dep_child = next(
                (
                    t.task_id
                    for t in all_tasks
                    if t.status != TaskStatus.COMPLETED and task_id in t.depends_on
                ),
                None,
            )
            if dep_child is not None:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Task {task_id} is required by unfinished task {dep_child}",
                    HTTP_CONFLICT,
                )
            busy = active_worktree_ids | (
                self._get_active_worktrees() if self._get_active_worktrees else frozenset[str]()
            )
            if existing.worktree_id and existing.worktree_id in busy:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Task {task_id} worktree is currently active",
                    HTTP_CONFLICT,
                )
            if existing.worktree_id:
                await self._worktrees.remove_worktree(existing.worktree_id)
                cleared = await self._db.update_task(
                    task_id, TaskPatch(worktree_id=None, worktree_path=None)
                )
                await self._events.publish(TaskUpdatedEvent(payload=cleared))
            await delete_task_log(self._worktrees.repo_root, task_id)
            await self._db.delete_task(task_id)
            await asyncio.shield(
                self._events.publish(TaskDeletedEvent(payload=TaskDeletedPayload(task_id=task_id)))
            )
        return DeleteTaskResponse(task_id=task_id, deleted=True)

    async def get_task_log(self, task_id: str) -> TaskLogResponse:
        await self._get_task_or_404(task_id)
        content = await read_clean_task_log(self._worktrees.repo_root, task_id)
        return TaskLogResponse(task_id=task_id, log=content)
