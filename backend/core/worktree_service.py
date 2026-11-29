"""隔离区统一核心业务服务：Diff 提取、活跃态并发保护合并与依赖安全清理。"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.board import TaskBoardService
from core.events import EventPublisher
from core.git_ops import resolve_git_toplevel, run_git
from core.lifecycle_guard import TaskLifecycleMutex
from core.orchestrator import DEFAULT_SLOTS, Orchestrator, OrchestratorDeps
from core.policy import PolicyProxy
from core.slot_registry import SlotRegistry
from core.terminal_hub import TerminalHub
from core.workspace_lock import WorkspaceLock
from core.worktree import WorktreeManager
from core.worktree_create import await_uninterruptible
from core.worktree_ownership import (
    has_owned_worktree_artifact,
    query_ref_state,
)
from core.worktree_registration import require_released_registration
from db.blackboard import ACTIVE_STATUSES, BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import RemoveWorktreeResponse, TaskPatch, WorktreeDiffResponse
from models.schemas import MergeResult, TaskStatus, WorkspaceInfo, normalize_id_key
from models.ws import TaskUpdatedEvent, WorkspaceChangedEvent


async def resolve_effective_root(candidate_root: Path) -> Path:
    resolved = await asyncio.to_thread(candidate_root.resolve)
    if not await asyncio.to_thread(resolved.is_dir):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Workspace missing: {resolved}")
    return await resolve_git_toplevel(resolved) or resolved


async def recover_orphaned_tasks(db: BlackboardDB, repo_root: Path | None = None) -> None:
    for task in await db.list_tasks():
        if task.status not in ACTIVE_STATUSES:
            continue
        wt_id = task.worktree_id
        wt_path = task.worktree_path
        detail = "Interrupted by unexpected shutdown"
        if wt_id is None and repo_root is not None:
            try:
                if await has_owned_worktree_artifact(repo_root, task.task_id):
                    wt_id = task.task_id
                    candidate_dir = repo_root / ".harness" / "worktrees" / task.task_id
                    if await asyncio.to_thread(candidate_dir.is_dir):
                        wt_path = str(candidate_dir)
            except HarnessError as exc:
                detail = f"{detail}; cleanup pending: {exc}"
        patch = TaskPatch(
            status=TaskStatus.FAILED,
            assigned_agent_id=None,
            worktree_id=wt_id,
            worktree_path=wt_path,
            summary_result=detail,
        )
        await db.update_task(task.task_id, patch)


async def assert_worktree_idle(db: BlackboardDB, slots: SlotRegistry, worktree_id: str) -> None:
    all_tasks = await db.list_tasks()
    busy_tasks = {
        normalize_id_key(t.worktree_id)
        for t in all_tasks
        if t.status in ACTIVE_STATUSES and t.worktree_id
    }
    active_slots = {normalize_id_key(wid) for wid in slots.active_worktree_ids}
    if normalize_id_key(worktree_id) in (active_slots | busy_tasks):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Cannot operate on active worktree: {worktree_id}", HTTP_CONFLICT
        )


class WorktreeServiceDeps(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    db: BlackboardDB
    worktrees: WorktreeManager
    slots: SlotRegistry
    events: EventPublisher
    lifecycle: TaskLifecycleMutex
    refresh_workspace: Callable[[], Awaitable[WorkspaceInfo]]
    publish_workspace: Callable[[WorkspaceInfo], Awaitable[None]] | None = None


class WorktreeService:
    def __init__(self, deps: WorktreeServiceDeps) -> None:
        self._db = deps.db
        self._worktrees = deps.worktrees
        self._slots = deps.slots
        self._events = deps.events
        self._lifecycle = deps.lifecycle
        self._refresh_workspace = deps.refresh_workspace
        self._publish_workspace = deps.publish_workspace
        self._publish_lock = asyncio.Lock()
        self._remove_lock = asyncio.Lock()

    async def get_diff(self, worktree_id: str) -> WorktreeDiffResponse:
        return await self._worktrees.get_diff(worktree_id)

    async def merge_worktree(
        self, worktree_id: str, commit_message: str | None = None
    ) -> MergeResult:
        result = await self._worktrees.merge_worktree(worktree_id, commit_message)
        if result.merged:
            async with self._publish_lock:
                info = await self._refresh_workspace()
                if self._publish_workspace is not None:
                    await self._publish_workspace(info)
                else:
                    await self._events.publish(WorkspaceChangedEvent(payload=info))
        return result

    async def _reconcile_removed_worktree(self, worktree_id: str) -> None:
        wt_key = normalize_id_key(worktree_id)
        all_tasks = await self._db.list_tasks()
        for task in all_tasks:
            if task.worktree_id and normalize_id_key(task.worktree_id) == wt_key:
                patch = TaskPatch(worktree_id=None, worktree_path=None)
                cleared = await self._db.update_task(task.task_id, patch)
                await self._events.publish(TaskUpdatedEvent(payload=cleared))
        await self._slots.clear_worktree(worktree_id)

    async def _is_completely_absent(self, worktree_id: str) -> tuple[bool, str]:
        ref_res = await query_ref_state(
            self._worktrees.repo_root, f"refs/heads/harness/{worktree_id}"
        )
        wt_dir = self._worktrees.repo_root / ".harness" / "worktrees" / worktree_id
        dir_exists = await asyncio.to_thread(os.path.lexists, wt_dir)
        if ref_res.state != "absent":
            return False, ref_res.detail or f"Git branch 'harness/{worktree_id}' still exists"
        if dir_exists:
            return False, f"Worktree directory '{worktree_id}' still exists"
        try:
            await require_released_registration(self._worktrees.repo_root, worktree_id, run_git)
        except HarnessError as exc:
            return False, exc.message
        return True, ""

    async def _finish_removal(self, worktree_id: str, interrupted: bool) -> None:
        absent, detail = await self._is_completely_absent(worktree_id)
        if absent:
            await self._reconcile_removed_worktree(worktree_id)
        elif not interrupted:
            raise HarnessError(ErrorCode.CONFLICT, detail, HTTP_CONFLICT)

    async def remove_worktree(self, worktree_id: str) -> RemoveWorktreeResponse:
        async with self._remove_lock, self._lifecycle.worktree_scope(worktree_id):
            try:
                await self._worktrees.remove_worktree(worktree_id)
            except asyncio.CancelledError:
                await await_uninterruptible(self._finish_removal(worktree_id, interrupted=True))
                raise
            await await_uninterruptible(self._finish_removal(worktree_id, interrupted=False))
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


class BundleBuildSpec(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    effective_root: Path
    api_port: int
    events: EventPublisher
    hub: TerminalHub
    policy: PolicyProxy
    recent_snapshot: tuple[str, ...]
    get_recent: Callable[[], list[str]]
    publish_workspace: Callable[[WorktreeManager, WorkspaceInfo], Awaitable[None]] | None = None
    workspace_id: str | None = None


async def build_workspace_bundle(spec: BundleBuildSpec) -> WorkspaceBundle:
    stack = AsyncExitStack()
    try:
        await stack.enter_async_context(WorkspaceLock(spec.effective_root, spec.api_port))
        db = await stack.enter_async_context(
            BlackboardDB(spec.effective_root / ".harness" / "blackboard.db")
        )
        await recover_orphaned_tasks(db, spec.effective_root)
        slots = SlotRegistry(spec.events, DEFAULT_SLOTS)
        repo_holder: list[Path] = [spec.effective_root]
        lifecycle = TaskLifecycleMutex(db, lambda: repo_holder[0], slots=slots)
        worktrees = WorktreeManager(spec.effective_root, guard=lifecycle.guard_scope)
        repo_holder[0] = worktrees.repo_root
        info = await worktrees.inspect_repo(spec.recent_snapshot)
        repo_holder[0] = Path(info.repo_root)
        board = TaskBoardService(db, worktrees, spec.events, lifecycle)
        pub_fn = spec.publish_workspace
        wt_deps = WorktreeServiceDeps(
            db=db,
            worktrees=worktrees,
            slots=slots,
            events=spec.events,
            lifecycle=lifecycle,
            refresh_workspace=lambda: worktrees.inspect_repo(spec.get_recent()),
            publish_workspace=(lambda ws: pub_fn(worktrees, ws)) if pub_fn is not None else None,
        )
        deps = OrchestratorDeps(
            db=db,
            worktrees=worktrees,
            hub=spec.hub,
            policy=spec.policy,
            events=spec.events,
            slots=slots,
            api_port=spec.api_port,
            workspace_id=spec.workspace_id,
        )
        return WorkspaceBundle(
            stack=stack,
            db=db,
            worktrees=worktrees,
            worktree_ops=WorktreeService(wt_deps),
            board=board,
            slots=slots,
            orchestrator=Orchestrator(deps),
            effective_root=spec.effective_root,
            info=info,
        )
    except BaseException:
        await asyncio.shield(stack.aclose())
        raise
