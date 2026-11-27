"""基于 AsyncExitStack 的工作区全局运行时容器（管理黑板 DB、隔离区与原子热切）。"""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from pathlib import Path

from core.board import TaskBoardService
from core.events import EventBus
from core.git_ops import resolve_git_toplevel
from core.local_endpoint import DEFAULT_PORT
from core.orchestrator import Orchestrator
from core.policy import PolicyProxy
from core.recent_store import (
    load_recent_workspaces,
    merge_recent_workspaces,
    record_recent_workspace,
)
from core.slot_registry import SlotRegistry
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from core.worktree_service import (
    BundleBuildSpec,
    WorkspaceBundle,
    WorktreeService,
    build_workspace_bundle,
)
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import HealthResponse, RemoveWorktreeResponse, TaskPatch
from models.schemas import TaskStatus, WorkspaceInfo
from models.ws import TaskUpdatedEvent, WorkspaceChangedEvent

MAX_RECENT_WORKSPACES = 8


class WorkspaceRuntime:
    def __init__(
        self,
        initial_workspace: Path,
        api_port: int = DEFAULT_PORT,
        parent_pid: int | None = None,
        recent_store_path: Path | None = None,
    ) -> None:
        self._workspace_root = initial_workspace
        self._api_port = api_port
        self._parent_pid = parent_pid
        self._recent_store_path = recent_store_path
        self._events = EventBus()
        self._policy = PolicyProxy(self._events, self._sync_approval_wait, api_port=api_port)
        self._hub = TerminalHub(self._policy)
        self._stack: AsyncExitStack | None = None
        self._db: BlackboardDB | None = None
        self._worktrees: WorktreeManager | None = None
        self._worktree_ops: WorktreeService | None = None
        self._board: TaskBoardService | None = None
        self._slots: SlotRegistry | None = None
        self._orchestrator: Orchestrator | None = None
        self._workspace_info: WorkspaceInfo | None = None
        self._recent: list[str] = []
        self._switch_lock = asyncio.Lock()
        self._switching = False
        self._switch_gen = 0

    def _require_ready[T](self, component: T | None, name: str) -> T:
        if self._switching:
            raise HarnessError(ErrorCode.CONFLICT, "Workspace switch in progress", HTTP_CONFLICT)
        if component is None:
            raise RuntimeError(f"WorkspaceRuntime {name} is not initialized")
        return component

    @property
    def parent_pid(self) -> int | None:
        return self._parent_pid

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
        return self._require_ready(self._worktrees, "worktree manager")

    @property
    def worktree_ops(self) -> WorktreeService:
        return self._require_ready(self._worktree_ops, "worktree service")

    @property
    def board(self) -> TaskBoardService:
        return self._require_ready(self._board, "board service")

    @property
    def orchestrator(self) -> Orchestrator:
        return self._require_ready(self._orchestrator, "orchestrator")

    async def _sync_approval_wait(self, agent_id: str, task_id: str | None, waiting: bool) -> None:
        if self._slots is not None:
            has_runner = bool(self._orchestrator and agent_id in self._orchestrator.live_runner_ids)
            await self._slots.sync_approval_wait(agent_id, waiting, has_runner)
        if task_id is None or self._db is None:
            return
        expected = TaskStatus.RUNNING if waiting else TaskStatus.WAITING_APPROVAL
        target = TaskStatus.WAITING_APPROVAL if waiting else TaskStatus.RUNNING
        try:
            updated = await self._db.update_task(
                task_id, TaskPatch(status=target), expected_status=expected
            )
        except HarnessError:
            return
        await self._events.publish(TaskUpdatedEvent(payload=updated))

    async def _resolve_effective_root(self, candidate_root: Path) -> Path:
        resolved = await asyncio.to_thread(candidate_root.resolve)
        if not await asyncio.to_thread(resolved.is_dir):
            raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Workspace missing: {resolved}")
        return await resolve_git_toplevel(resolved) or resolved

    async def _build_workspace_bundle(self, effective_root: Path) -> WorkspaceBundle:
        next_recent = tuple(
            merge_recent_workspaces(str(effective_root), self._recent, (), MAX_RECENT_WORKSPACES)
        )
        return await build_workspace_bundle(
            BundleBuildSpec(
                effective_root=effective_root,
                api_port=self._api_port,
                events=self._events,
                hub=self._hub,
                policy=self._policy,
                recent_snapshot=next_recent,
                get_recent=lambda: self._recent,
            )
        )

    def _activate_bundle(self, bundle: WorkspaceBundle) -> None:
        self._stack, self._db = bundle.stack, bundle.db
        self._worktrees, self._worktree_ops = bundle.worktrees, bundle.worktree_ops
        self._board, self._slots, self._orchestrator = (
            bundle.board,
            bundle.slots,
            bundle.orchestrator,
        )
        self._workspace_root, self._workspace_info = bundle.effective_root, bundle.info
        self._switch_gen += 1
        self._merge_recent_list([])

    async def startup(self) -> WorkspaceInfo:
        effective_root = await self._resolve_effective_root(self._workspace_root)
        bundle = await self._build_workspace_bundle(effective_root)
        self._activate_bundle(bundle)
        args = (self._recent_store_path, str(effective_root), self._recent, MAX_RECENT_WORKSPACES)
        self._recent = await record_recent_workspace(*args)
        self._workspace_info = self._with_recent(bundle.info)
        return self._workspace_info

    async def shutdown(self) -> None:
        orch, stack = self._orchestrator, self._stack
        self._switch_gen += 1
        self._db = self._worktrees = self._worktree_ops = self._board = self._slots = (
            self._orchestrator
        ) = self._stack = None
        if orch is not None:
            await asyncio.shield(orch.stop_orchestrator(close=True))
        await asyncio.shield(self._policy.clear_scope())
        self._hub.bind_session(
            SessionBinding(agent_id="*", workspace_root=self._workspace_root, clear_history=True),
            None,
        )
        if stack is not None:
            await asyncio.shield(stack.aclose())

    def _ensure_idle_for_switch(self) -> None:
        if self._orchestrator is not None and self._orchestrator.has_active_work:
            msg = "Cannot switch workspace while orchestrator or agents are active"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)

    def _merge_recent_list(self, items: list[str]) -> list[str]:
        active = str(self._workspace_root) if self._worktrees is not None else ""
        self._recent = merge_recent_workspaces(active, items, self._recent, MAX_RECENT_WORKSPACES)
        return self._recent

    def _with_recent(self, info: WorkspaceInfo) -> WorkspaceInfo:
        return info.model_copy(update={"recent_workspaces": tuple(self._recent)})

    async def switch_workspace(self, repo_root: Path) -> WorkspaceInfo:
        async with self._switch_lock:
            self._ensure_idle_for_switch()
            effective_root = await self._resolve_effective_root(repo_root)
            if self._worktrees is not None and effective_root == self._workspace_root:
                args = (
                    self._recent_store_path,
                    str(effective_root),
                    self._recent,
                    MAX_RECENT_WORKSPACES,
                )
                self._recent = await record_recent_workspace(*args)
                self._workspace_info = await self._worktrees.inspect_repo(self._recent)
                return self._workspace_info
            bundle = await self._build_workspace_bundle(effective_root)
            self._switching = True
            try:
                self._ensure_idle_for_switch()
                await self.shutdown()
                self._activate_bundle(bundle)
                my_gen = self._switch_gen
            except BaseException:
                await asyncio.shield(bundle.stack.aclose())
                raise
            finally:
                self._switching = False
        recent = await record_recent_workspace(
            self._recent_store_path, str(effective_root), self._recent, MAX_RECENT_WORKSPACES
        )
        async with self._switch_lock:
            self._merge_recent_list(recent)
            if my_gen != self._switch_gen or self._worktrees is None:
                if self._workspace_info is not None:
                    self._workspace_info = self._with_recent(self._workspace_info)
                return self._workspace_info or self._with_recent(bundle.info)
            self._workspace_info = self._with_recent(bundle.info)
            await self._events.publish(WorkspaceChangedEvent(payload=self._workspace_info))
            return self._workspace_info

    async def health(self) -> HealthResponse:
        gen_before, wt = self._switch_gen, self._worktrees
        if self._recent_store_path is not None:
            loaded = await load_recent_workspaces(self._recent_store_path, MAX_RECENT_WORKSPACES)
            if self._switch_gen == gen_before:
                self._merge_recent_list(loaded)
        if wt is not None and self._switch_gen == gen_before:
            inspected = await wt.inspect_repo(self._recent)
            if self._switch_gen == gen_before:
                self._workspace_info = inspected
        info = self._workspace_info or WorkspaceInfo(
            repo_root=str(self._workspace_root), is_git_repo=False
        )
        active = self._orchestrator.active_agent_count if self._orchestrator else 0
        return HealthResponse(workspace=info, active_agents=active, parent_pid=self._parent_pid)

    async def remove_worktree(self, worktree_id: str) -> RemoveWorktreeResponse:
        return await self.worktree_ops.remove_worktree(worktree_id)
