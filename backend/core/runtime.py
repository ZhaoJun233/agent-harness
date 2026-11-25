"""基于 AsyncExitStack 的工作区全局运行时容器（管理黑板 DB、隔离区与热切防线）。"""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from pathlib import Path

from core.board import TaskBoardService
from core.events import EventBus
from core.git_ops import resolve_git_toplevel
from core.orchestrator import Orchestrator, OrchestratorDeps
from core.policy import PolicyProxy
from core.terminal_hub import TerminalHub
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import HealthResponse, RemoveWorktreeResponse, TaskPatch
from models.schemas import TaskStatus, WorkspaceInfo
from models.ws import TaskUpdatedEvent, WorkspaceChangedEvent

MAX_RECENT_WORKSPACES = 8


class WorkspaceRuntime:
    def __init__(self, initial_workspace: Path) -> None:
        self._workspace_root = initial_workspace
        self._events = EventBus()
        self._policy = PolicyProxy(self._events)
        self._hub = TerminalHub(self._policy)
        self._stack: AsyncExitStack | None = None
        self._db: BlackboardDB | None = None
        self._worktrees: WorktreeManager | None = None
        self._board: TaskBoardService | None = None
        self._orchestrator: Orchestrator | None = None
        self._workspace_info: WorkspaceInfo | None = None
        self._recent: list[str] = []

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
        assert self._worktrees is not None
        return self._worktrees

    @property
    def board(self) -> TaskBoardService:
        assert self._board is not None
        return self._board

    @property
    def orchestrator(self) -> Orchestrator:
        assert self._orchestrator is not None
        return self._orchestrator

    def _record_recent(self, repo_root: Path) -> None:
        text = str(repo_root)
        self._recent = [text, *(item for item in self._recent if item != text)][
            :MAX_RECENT_WORKSPACES
        ]

    async def _mount_workspace(self, candidate_root: Path) -> WorkspaceInfo:
        resolved = await asyncio.to_thread(candidate_root.resolve)
        if not await asyncio.to_thread(resolved.is_dir):
            raise HarnessError(
                ErrorCode.VALIDATION_ERROR, f"Workspace directory does not exist: {resolved}"
            )
        git_root = await resolve_git_toplevel(resolved)
        effective_root = git_root or resolved
        stack = AsyncExitStack()
        try:
            db = await stack.enter_async_context(
                BlackboardDB(effective_root / ".harness" / "blackboard.db")
            )
            worktrees = WorktreeManager(effective_root)
            self._record_recent(effective_root)
            info = await worktrees.inspect_repo(self._recent)
            board = TaskBoardService(db, worktrees, self._events)
            orchestrator = Orchestrator(
                OrchestratorDeps(
                    db=db,
                    worktrees=worktrees,
                    hub=self._hub,
                    policy=self._policy,
                    events=self._events,
                )
            )
        except BaseException:
            await asyncio.shield(stack.aclose())
            raise
        self._stack = stack
        self._db = db
        self._worktrees = worktrees
        self._board = board
        self._orchestrator = orchestrator
        self._workspace_root = effective_root
        self._workspace_info = info
        return info

    async def startup(self) -> WorkspaceInfo:
        return await self._mount_workspace(self._workspace_root)

    async def shutdown(self) -> None:
        if self._orchestrator is not None and self._orchestrator.has_active_work:
            await asyncio.shield(self._orchestrator.stop_orchestrator())
        if self._stack is not None:
            stack = self._stack
            self._stack = None
            await asyncio.shield(stack.aclose())
        self._db = None
        self._worktrees = None
        self._board = None
        self._orchestrator = None

    async def switch_workspace(self, repo_root: Path) -> WorkspaceInfo:
        if self._orchestrator is not None and self._orchestrator.has_active_work:
            raise HarnessError(
                ErrorCode.CONFLICT,
                "Cannot switch workspace while orchestrator or agents are active",
                HTTP_CONFLICT,
            )
        await self.shutdown()
        info = await self._mount_workspace(repo_root)
        await self._events.publish(WorkspaceChangedEvent(payload=info))
        return info

    async def health(self) -> HealthResponse:
        info = self._workspace_info or WorkspaceInfo(
            repo_root=str(self._workspace_root), is_git_repo=False
        )
        active = self._orchestrator.active_agent_count if self._orchestrator else 0
        return HealthResponse(workspace=info, active_agents=active)

    async def remove_worktree(self, worktree_id: str) -> RemoveWorktreeResponse:
        assert (
            self._db is not None and self._worktrees is not None and self._orchestrator is not None
        )
        if worktree_id in self._orchestrator.active_worktree_ids:
            raise HarnessError(
                ErrorCode.CONFLICT,
                f"Cannot remove active worktree: {worktree_id}",
                HTTP_CONFLICT,
            )
        all_tasks = await self._db.list_tasks()
        by_id = {task.task_id: task for task in all_tasks}
        dep_wt_ids: list[str] = []
        for task in all_tasks:
            if task.status == TaskStatus.COMPLETED:
                continue
            for dep in task.depends_on:
                parent = by_id.get(dep)
                if parent is not None and parent.worktree_id is not None:
                    dep_wt_ids.append(parent.worktree_id)
        protected = frozenset(dep_wt_ids)
        await self._worktrees.remove_worktree(worktree_id, protected_ids=protected)
        for task in all_tasks:
            if task.worktree_id == worktree_id:
                cleared = await self._db.update_task(
                    task.task_id, TaskPatch(worktree_id=None, worktree_path=None)
                )
                await self._events.publish(TaskUpdatedEvent(payload=cleared))
        return RemoveWorktreeResponse(worktree_id=worktree_id, removed=True)
