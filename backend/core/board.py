"""任务看板领域服务：创建、查询、失败一键重试清理与安全删除。"""

from __future__ import annotations

from core.events import EventBus
from core.task_logger import delete_task_log, read_clean_task_log
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import (
    CreateTaskRequest,
    DeleteTaskResponse,
    RetryTaskRequest,
    TaskLogResponse,
    TaskPatch,
)
from models.schemas import TaskSpec, TaskStatus
from models.ws import TaskDeletedEvent, TaskDeletedPayload, TaskUpdatedEvent


class TaskBoardService:
    def __init__(self, db: BlackboardDB, worktrees: WorktreeManager, events: EventBus) -> None:
        self._db = db
        self._worktrees = worktrees
        self._events = events

    async def _get_task_or_404(self, task_id: str) -> TaskSpec:
        for task in await self._db.list_tasks():
            if task.task_id == task_id:
                return task
        raise HarnessError(ErrorCode.NOT_FOUND, f"Task not found: {task_id}", HTTP_NOT_FOUND)

    async def create_task(self, req: CreateTaskRequest) -> TaskSpec:
        created = await self._db.create_task(req)
        await self._events.publish(TaskUpdatedEvent(payload=created))
        return created

    async def list_tasks(self) -> list[TaskSpec]:
        return await self._db.list_tasks()

    async def retry_task(
        self, task_id: str, req: RetryTaskRequest, active_worktree_ids: frozenset[str] = frozenset()
    ) -> TaskSpec:
        existing = await self._get_task_or_404(task_id)
        if existing.status != TaskStatus.FAILED:
            raise HarnessError(
                ErrorCode.CONFLICT,
                f"Only FAILED tasks can be retried (current: {existing.status})",
                HTTP_CONFLICT,
            )
        if existing.worktree_id and existing.worktree_id in active_worktree_ids:
            raise HarnessError(
                ErrorCode.CONFLICT,
                f"Worktree {existing.worktree_id} is still busy",
                HTTP_CONFLICT,
            )
        if existing.worktree_id:
            await self._worktrees.remove_worktree(existing.worktree_id)
        patch = TaskPatch(
            status=TaskStatus.PENDING,
            prompt=req.prompt if req.prompt is not None else existing.prompt,
            verify_cmd=req.verify_cmd if req.verify_cmd is not None else existing.verify_cmd,
            assigned_agent_id=None,
            worktree_id=None,
            worktree_path=None,
            base_commit=None,
            summary_result=None,
        )
        updated = await self._db.update_task(task_id, patch)
        await self._events.publish(TaskUpdatedEvent(payload=updated))
        return updated

    async def delete_task(
        self, task_id: str, active_worktree_ids: frozenset[str] = frozenset()
    ) -> DeleteTaskResponse:
        existing = await self._get_task_or_404(task_id)
        if existing.worktree_id and existing.worktree_id in active_worktree_ids:
            raise HarnessError(
                ErrorCode.CONFLICT, f"Task {task_id} worktree is currently active", HTTP_CONFLICT
            )
        await self._db.delete_task(task_id)
        await delete_task_log(self._worktrees.repo_root, task_id)
        if existing.worktree_id:
            await self._worktrees.remove_worktree(existing.worktree_id)
        await self._events.publish(TaskDeletedEvent(payload=TaskDeletedPayload(task_id=task_id)))
        return DeleteTaskResponse(task_id=task_id, deleted=True)

    async def get_task_log(self, task_id: str) -> TaskLogResponse:
        await self._get_task_or_404(task_id)
        content = await read_clean_task_log(self._worktrees.repo_root, task_id)
        return TaskLogResponse(task_id=task_id, log=content)
