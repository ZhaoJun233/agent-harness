"""基于 AsyncExitStack 的工作区全局运行时容器（管理黑板 DB、隔离区与原子热切）。"""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.board import TaskBoardService
from core.events import EventBus
from core.exec_gate import collect_protected_worktrees
from core.git_ops import resolve_git_toplevel
from core.orchestrator import DEFAULT_SLOTS, Orchestrator, OrchestratorDeps
from core.policy import PolicyProxy
from core.slot_registry import SlotRegistry
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from db.blackboard import ACTIVE_STATUSES, BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import HealthResponse, RemoveWorktreeResponse, TaskPatch
from models.schemas import TaskStatus, WorkspaceInfo
from models.ws import TaskUpdatedEvent, WorkspaceChangedEvent

MAX_RECENT_WORKSPACES = 8


class _WorkspaceBundle(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    stack: AsyncExitStack
    db: BlackboardDB
    worktrees: WorktreeManager
    board: TaskBoardService
    slots: SlotRegistry
    orchestrator: Orchestrator
    effective_root: Path
    info: WorkspaceInfo


class WorkspaceRuntime:
    def __init__(self, initial_workspace: Path) -> None:
        self._workspace_root = initial_workspace
        self._events = EventBus()
        self._policy = PolicyProxy(self._events, on_wait_change=self._sync_approval_wait)
        self._hub = TerminalHub(self._policy)
        self._stack: AsyncExitStack | None = None
        self._db: BlackboardDB | None = None
        self._worktrees: WorktreeManager | None = None
        self._board: TaskBoardService | None = None
        self._slots: SlotRegistry | None = None
        self._orchestrator: Orchestrator | None = None
        self._workspace_info: WorkspaceInfo | None = None
        self._recent: list[str] = []
        self._switch_lock = asyncio.Lock()

    @property
    def events(self) -> EventBus:
        return self._events

    @property
    def policy(self) -> PolicyProxy:
        return self._policy

    @property
    def terminal_hub(self) -> TerminalHub:
        return self._hub

    @property
    def worktree(self) -> WorktreeManager:
        if self._worktrees is None:
            raise RuntimeError("WorkspaceRuntime worktree manager is not initialized")
        return self._worktrees

    @property
    def board(self) -> TaskBoardService:
        if self._board is None:
            raise RuntimeError("WorkspaceRuntime board service is not initialized")
        return self._board

    @property
    def orchestrator(self) -> Orchestrator:
        if self._orchestrator is None:
            raise RuntimeError("WorkspaceRuntime orchestrator is not initialized")
        return self._orchestrator

    def _record_recent(self, repo_root: Path) -> None:
        text = str(repo_root)
        self._recent = [text, *(item for item in self._recent if item != text)][
            :MAX_RECENT_WORKSPACES
        ]

    async def _sync_approval_wait(self, agent_id: str, task_id: str | None, waiting: bool) -> None:
        if self._slots is not None:
            has_runner = bool(self._orchestrator and agent_id in self._orchestrator.live_runner_ids)
            await self._slots.sync_approval_wait(agent_id, waiting, has_runner)
        if task_id is None or self._db is None:
            return
        matched = [t for t in await self._db.list_tasks() if t.task_id == task_id]
        if not matched:
            return
        expected = TaskStatus.RUNNING if waiting else TaskStatus.WAITING_APPROVAL
        target = TaskStatus.WAITING_APPROVAL if waiting else TaskStatus.RUNNING
        if matched[0].status == expected:
            updated = await self._db.update_task(task_id, TaskPatch(status=target))
            await self._events.publish(TaskUpdatedEvent(payload=updated))

    async def _recover_orphaned_tasks(self, db: BlackboardDB) -> None:
        patch = TaskPatch(
            status=TaskStatus.FAILED,
            assigned_agent_id=None,
            summary_result="Interrupted by unexpected shutdown",
        )
        for task in await db.list_tasks():
            if task.status in ACTIVE_STATUSES:
                await db.update_task(task.task_id, patch)

    async def _build_workspace_bundle(self, candidate_root: Path) -> _WorkspaceBundle:
        resolved = await asyncio.to_thread(candidate_root.resolve)
        if not await asyncio.to_thread(resolved.is_dir):
            raise HarnessError(
                ErrorCode.VALIDATION_ERROR, f"Workspace directory does not exist: {resolved}"
            )
        git_root = await resolve_git_toplevel(resolved)
        effective_root = git_root or resolved
        next_recent = [str(effective_root), *(x for x in self._recent if x != str(effective_root))][
            :MAX_RECENT_WORKSPACES
        ]
        stack = AsyncExitStack()
        try:
            db = await stack.enter_async_context(
                BlackboardDB(effective_root / ".harness" / "blackboard.db")
            )
            await self._recover_orphaned_tasks(db)
            worktrees = WorktreeManager(effective_root)
            info = await worktrees.inspect_repo(next_recent)
            board = TaskBoardService(db, worktrees, self._events)
            slots = SlotRegistry(self._events, DEFAULT_SLOTS)
            deps = OrchestratorDeps(
                db=db,
                worktrees=worktrees,
                hub=self._hub,
                policy=self._policy,
                events=self._events,
                slots=slots,
            )
            orchestrator = Orchestrator(deps)
        except BaseException:
            await asyncio.shield(stack.aclose())
            raise
        return _WorkspaceBundle(
            stack=stack,
            db=db,
            worktrees=worktrees,
            board=board,
            slots=slots,
            orchestrator=orchestrator,
            effective_root=effective_root,
            info=info,
        )

    def _activate_bundle(self, bundle: _WorkspaceBundle) -> None:
        self._stack = bundle.stack
        self._db = bundle.db
        self._worktrees = bundle.worktrees
        self._board = bundle.board
        self._slots = bundle.slots
        self._orchestrator = bundle.orchestrator
        self._workspace_root = bundle.effective_root
        self._workspace_info = bundle.info
        self._record_recent(bundle.effective_root)

    async def startup(self) -> WorkspaceInfo:
        bundle = await self._build_workspace_bundle(self._workspace_root)
        self._activate_bundle(bundle)
        return bundle.info

    async def shutdown(self) -> None:
        if self._orchestrator is not None and self._orchestrator.has_active_work:
            await asyncio.shield(self._orchestrator.stop_orchestrator())
        await asyncio.shield(self._policy.clear_scope())
        self._hub.bind_session(
            SessionBinding(agent_id="*", workspace_root=self._workspace_root, clear_history=True),
            None,
        )
        if self._stack is not None:
            stack = self._stack
            self._stack = None
            await asyncio.shield(stack.aclose())
        self._db = None
        self._worktrees = None
        self._board = None
        self._slots = None
        self._orchestrator = None

    def _ensure_idle_for_switch(self) -> None:
        if self._orchestrator is not None and self._orchestrator.has_active_work:
            msg = "Cannot switch workspace while orchestrator or agents are active"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)

    async def switch_workspace(self, repo_root: Path) -> WorkspaceInfo:
        async with self._switch_lock:
            self._ensure_idle_for_switch()
            bundle = await self._build_workspace_bundle(repo_root)
            try:
                self._ensure_idle_for_switch()
                await self.shutdown()
            except BaseException:
                await asyncio.shield(bundle.stack.aclose())
                raise
            self._activate_bundle(bundle)
        await self._events.publish(WorkspaceChangedEvent(payload=bundle.info))
        return bundle.info

    async def health(self) -> HealthResponse:
        if self._worktrees is not None:
            self._workspace_info = await self._worktrees.inspect_repo(self._recent)
        info = self._workspace_info or WorkspaceInfo(
            repo_root=str(self._workspace_root), is_git_repo=False
        )
        active = self._orchestrator.active_agent_count if self._orchestrator else 0
        return HealthResponse(workspace=info, active_agents=active)

    async def remove_worktree(self, worktree_id: str) -> RemoveWorktreeResponse:
        if self._db is None or self._worktrees is None or self._orchestrator is None:
            raise RuntimeError("WorkspaceRuntime is not initialized")
        all_tasks = await self._db.list_tasks()
        busy_wt = {
            t.worktree_id for t in all_tasks if t.status in ACTIVE_STATUSES and t.worktree_id
        }
        if worktree_id in (self._orchestrator.active_worktree_ids | busy_wt):
            raise HarnessError(
                ErrorCode.CONFLICT, f"Cannot remove active worktree: {worktree_id}", HTTP_CONFLICT
            )
        protected = await collect_protected_worktrees(self._worktrees.repo_root, all_tasks)
        await self._worktrees.remove_worktree(worktree_id, protected_ids=protected)
        for task in all_tasks:
            if task.worktree_id == worktree_id:
                cleared = await self._db.update_task(
                    task.task_id, TaskPatch(worktree_id=None, worktree_path=None)
                )
                await self._events.publish(TaskUpdatedEvent(payload=cleared))
        if self._slots is not None:
            await self._slots.clear_worktree(worktree_id)
        return RemoveWorktreeResponse(worktree_id=worktree_id, removed=True)
