"""任务看板领域服务：创建、查询、失败一键重试清理与安全删除。"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Callable
from pathlib import Path

from core.events import EventPublisher
from core.git_ops import run_git
from core.lifecycle_guard import TaskLifecycleMutex
from core.policy_rules import evaluate_command
from core.task_logger import delete_task_log, read_clean_task_log
from core.worktree import WorktreeManager
from core.worktree_create import await_uninterruptible
from core.worktree_ownership import has_owned_worktree_artifact, query_ref_state
from core.worktree_registration import require_released_registration
from db.blackboard import ACTIVE_STATUSES, BlackboardDB
from models.errors import HTTP_CONFLICT, HTTP_FORBIDDEN, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import (
    CreateTaskRequest,
    DeleteTaskResponse,
    RetryTaskRequest,
    TaskLogResponse,
    TaskPatch,
)
from models.schemas import RiskLevel, TaskSpec, TaskStatus, normalize_id_key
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
        events: EventPublisher,
        lifecycle_or_active: TaskLifecycleMutex | Callable[[], frozenset[str]] | None = None,
    ) -> None:
        self._db = db
        self._worktrees = worktrees
        self._events = events
        self._lifecycle = (
            lifecycle_or_active
            if isinstance(lifecycle_or_active, TaskLifecycleMutex)
            else TaskLifecycleMutex(
                db, lambda: worktrees.repo_root, get_active_worktrees=lifecycle_or_active
            )
        )
        self._op_lock = asyncio.Lock()

    async def _get_task_or_404(self, task_id: str) -> TaskSpec:
        for task in await self._db.list_tasks():
            if task.task_id == task_id:
                return task
        raise HarnessError(ErrorCode.NOT_FOUND, f"Task not found: {task_id}", HTTP_NOT_FOUND)

    async def create_task(self, req: CreateTaskRequest) -> TaskSpec:
        await asyncio.to_thread(_validate_verify_cmd, req.verify_cmd, self._worktrees.repo_root)
        created = await self._lifecycle.create_task_locked(req)
        await self._events.publish(TaskUpdatedEvent(payload=created))
        return created

    async def list_tasks(self) -> list[TaskSpec]:
        return await self._db.list_tasks()

    async def _remove_owned_worktree(self, worktree_id: str) -> None:
        if not await self._worktrees.remove_worktree(worktree_id):
            raise HarnessError(
                ErrorCode.CONFLICT, f"Unmanaged branch: {worktree_id}", HTTP_CONFLICT
            )

    async def _reconcile_removed_if_absent(self, existing: TaskSpec, wt_id: str) -> None:
        if existing.worktree_id is None:
            return
        ref = await query_ref_state(self._worktrees.repo_root, f"refs/heads/harness/{wt_id}")
        wt_dir = self._worktrees.repo_root / ".harness" / "worktrees" / wt_id
        if ref.state != "absent" or await asyncio.to_thread(os.path.lexists, wt_dir):
            return
        try:
            await require_released_registration(self._worktrees.repo_root, wt_id, run_git)
        except HarnessError:
            return
        cleared = await self._db.update_task(
            existing.task_id, TaskPatch(worktree_id=None, worktree_path=None)
        )
        await self._events.publish(TaskUpdatedEvent(payload=cleared))

    async def _remove_task_worktree(
        self, existing: TaskSpec, cleanup_wt_id: str, clear_now: bool
    ) -> None:
        try:
            await self._remove_owned_worktree(cleanup_wt_id)
        except asyncio.CancelledError:
            await await_uninterruptible(self._reconcile_removed_if_absent(existing, cleanup_wt_id))
            raise
        if clear_now and existing.worktree_id is not None:
            await await_uninterruptible(self._reconcile_removed_if_absent(existing, cleanup_wt_id))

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
            cleanup_wt_id = existing.worktree_id
            if cleanup_wt_id is None and await has_owned_worktree_artifact(
                self._worktrees.repo_root, task_id
            ):
                cleanup_wt_id = task_id
            busy = {
                normalize_id_key(wid) for wid in active_worktree_ids
            } | self._lifecycle.active_worktree_ids
            if cleanup_wt_id and normalize_id_key(cleanup_wt_id) in busy:
                raise HarnessError(
                    ErrorCode.CONFLICT, f"Worktree {cleanup_wt_id} is still busy", HTTP_CONFLICT
                )
            if cleanup_wt_id:
                async with self._lifecycle.worktree_scope(cleanup_wt_id, retrying=True):
                    await self._remove_task_worktree(existing, cleanup_wt_id, clear_now=False)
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
            try:
                updated = await self._db.update_task(task_id, patch)
            except asyncio.CancelledError:
                if cleanup_wt_id and existing.worktree_id is not None:
                    await await_uninterruptible(
                        self._reconcile_removed_if_absent(existing, cleanup_wt_id)
                    )
                raise
        await self._events.publish(TaskUpdatedEvent(payload=updated))
        return updated

    async def delete_task(
        self, task_id: str, active_worktree_ids: frozenset[str] = frozenset()
    ) -> DeleteTaskResponse:
        async with self._op_lock:
            existing = await self._get_task_or_404(task_id)
            if existing.status in ACTIVE_STATUSES:
                raise HarnessError(
                    ErrorCode.CONFLICT, f"Cannot delete active task {task_id}", HTTP_CONFLICT
                )
            cleanup_wt_id = existing.worktree_id
            if cleanup_wt_id is None and await has_owned_worktree_artifact(
                self._worktrees.repo_root, task_id
            ):
                cleanup_wt_id = task_id
            busy = {
                normalize_id_key(wid) for wid in active_worktree_ids
            } | self._lifecycle.active_worktree_ids
            if cleanup_wt_id and normalize_id_key(cleanup_wt_id) in busy:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Task {task_id} worktree is currently active",
                    HTTP_CONFLICT,
                )
            async with self._lifecycle.delete_scope(task_id, cleanup_wt_id):
                if cleanup_wt_id:
                    await self._remove_task_worktree(existing, cleanup_wt_id, clear_now=True)
                await delete_task_log(self._worktrees.repo_root, task_id)
                await self._db.delete_task(task_id)
                await asyncio.shield(
                    self._events.publish(
                        TaskDeletedEvent(payload=TaskDeletedPayload(task_id=task_id))
                    )
                )
        return DeleteTaskResponse(task_id=task_id, deleted=True)

    async def get_task_log(self, task_id: str) -> TaskLogResponse:
        await self._get_task_or_404(task_id)
        content = await read_clean_task_log(self._worktrees.repo_root, task_id)
        return TaskLogResponse(task_id=task_id, log=content)
