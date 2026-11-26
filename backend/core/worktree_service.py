"""隔离区统一核心业务服务：Diff 提取、活跃态并发保护合并与依赖安全清理。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.board import TaskBoardService
from core.events import EventBus
from core.exec_gate import collect_protected_worktrees
from core.orchestrator import Orchestrator
from core.slot_registry import SlotRegistry
from core.worktree import WorktreeManager
from db.blackboard import ACTIVE_STATUSES, BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import RemoveWorktreeResponse, TaskPatch, WorktreeDiffResponse
from models.schemas import MergeResult, TaskStatus, WorkspaceInfo
from models.ws import TaskUpdatedEvent, WorkspaceChangedEvent


async def recover_orphaned_tasks(db: BlackboardDB) -> None:
    patch = TaskPatch(
        status=TaskStatus.FAILED,
        assigned_agent_id=None,
        summary_result="Interrupted by unexpected shutdown",
    )
    for task in await db.list_tasks():
        if task.status in ACTIVE_STATUSES:
            await db.update_task(task.task_id, patch)


async def assert_worktree_idle(db: BlackboardDB, slots: SlotRegistry, worktree_id: str) -> None:
    all_tasks = await db.list_tasks()
    busy_tasks = {t.worktree_id for t in all_tasks if t.status in ACTIVE_STATUSES and t.worktree_id}
    if worktree_id in (slots.active_worktree_ids | busy_tasks):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Cannot operate on active worktree: {worktree_id}", HTTP_CONFLICT
        )


class WorktreeServiceDeps(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    db: BlackboardDB
    worktrees: WorktreeManager
    slots: SlotRegistry
    events: EventBus
    refresh_workspace: Callable[[], Awaitable[WorkspaceInfo]]


class WorktreeService:
    def __init__(self, deps: WorktreeServiceDeps) -> None:
        self._db = deps.db
        self._worktrees = deps.worktrees
        self._slots = deps.slots
        self._events = deps.events
        self._refresh_workspace = deps.refresh_workspace

    async def get_diff(self, worktree_id: str) -> WorktreeDiffResponse:
        return await self._worktrees.get_diff(worktree_id)

    async def merge_worktree(
        self, worktree_id: str, commit_message: str | None = None
    ) -> MergeResult:
        result = await self._worktrees.merge_worktree(worktree_id, commit_message)
        if result.merged:
            info = await self._refresh_workspace()
            await self._events.publish(WorkspaceChangedEvent(payload=info))
        return result

    async def remove_worktree(self, worktree_id: str) -> RemoveWorktreeResponse:
        await assert_worktree_idle(self._db, self._slots, worktree_id)
        all_tasks = await self._db.list_tasks()
        protected = await collect_protected_worktrees(self._worktrees.repo_root, all_tasks)
        await self._worktrees.remove_worktree(worktree_id, protected_ids=protected)
        for task in all_tasks:
            if task.worktree_id == worktree_id:
                patch = TaskPatch(worktree_id=None, worktree_path=None)
                cleared = await self._db.update_task(task.task_id, patch)
                await self._events.publish(TaskUpdatedEvent(payload=cleared))
        await self._slots.clear_worktree(worktree_id)
        return RemoveWorktreeResponse(worktree_id=worktree_id, removed=True)


class WorkspaceBundle(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    stack: AsyncExitStack
    db: BlackboardDB
    worktrees: WorktreeManager
    worktree_ops: WorktreeService
    board: TaskBoardService
    slots: SlotRegistry
    orchestrator: Orchestrator
    effective_root: Path
    info: WorkspaceInfo
