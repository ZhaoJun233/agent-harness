"""基于 AsyncExitStack 的工作区全局运行时容器（管理黑板 DB、隔离区与原子热切）。"""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from pathlib import Path

from core.board import TaskBoardService
from core.events import EventBus
from core.local_endpoint import DEFAULT_PORT
from core.orchestrator import Orchestrator
from core.policy import PolicyProxy
from core.recent_store import load_recent_workspaces, record_recent_workspace
from core.runtime_guard import (
    MAX_RECENT_WORKSPACES,
    RequestDrainGate,
    build_runtime_bundle,
    drain_and_close_components,
    merge_recent_snapshot,
    sync_task_approval_state,
)
from core.slot_registry import SlotRegistry
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from core.worktree_service import WorkspaceBundle, WorktreeService, resolve_effective_root
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import HealthResponse, RemoveWorktreeResponse
from models.schemas import WorkspaceInfo
from models.ws import WorkspaceChangedEvent


class WorkspaceRuntime:
    def __init__(
        self,
        initial_workspace: Path,
        api_port: int = DEFAULT_PORT,
        parent_pid: int | None = None,
        recent_store_path: Path | None = None,
    ) -> None:
        self._workspace_root, self._api_port = initial_workspace, api_port
        self._parent_pid, self._recent_store_path = parent_pid, recent_store_path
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
        self._switch_lock, self._drain_gate = asyncio.Lock(), RequestDrainGate()
        self._switch_owner: asyncio.Task[object] | None = None
        self._switching, self._switch_gen, self._info_seq = False, 0, 0

    @property
    def drain_gate(self) -> RequestDrainGate:
        return self._drain_gate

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
        if self._switching:
            return
        if self._slots is not None:
            has_runner = bool(self._orchestrator and agent_id in self._orchestrator.live_runner_ids)
            await self._slots.sync_approval_wait(agent_id, waiting, has_runner)
        await sync_task_approval_state(self._db, self._events, task_id, waiting)

    async def _publish_workspace_if_active(
        self, expected_wt: WorktreeManager, info: WorkspaceInfo
    ) -> None:
        async with self._switch_lock:
            if self._switching or self._worktrees is not expected_wt:
                return
            self._info_seq += 1
            self._workspace_info = self._with_recent(info)
            await self._events.publish(WorkspaceChangedEvent(payload=self._workspace_info))

    def _with_recent(self, info: WorkspaceInfo) -> WorkspaceInfo:
        return info.model_copy(update={"recent_workspaces": tuple(self._recent)})

    async def _build_workspace_bundle(self, effective_root: Path) -> WorkspaceBundle:
        recent = tuple(merge_recent_snapshot(str(effective_root), self._recent, []))
        return await build_runtime_bundle(
            effective_root,
            self._api_port,
            (self._events, self._hub, self._policy),
            (recent, lambda: self._recent),
            self._publish_workspace_if_active,
        )

    def _activate_bundle(self, bundle: WorkspaceBundle) -> None:
        self._stack, self._db = bundle.stack, bundle.db
        self._worktrees, self._worktree_ops = bundle.worktrees, bundle.worktree_ops
        self._board, self._slots = bundle.board, bundle.slots
        self._orchestrator, self._workspace_root = bundle.orchestrator, bundle.effective_root
        self._workspace_info, self._info_seq = bundle.info, 0
        self._switch_gen += 1
        self._merge_recent_list([])

    async def startup(self) -> WorkspaceInfo:
        root = await resolve_effective_root(self._workspace_root)
        bundle = await self._build_workspace_bundle(root)
        self._activate_bundle(bundle)
        self._recent = await record_recent_workspace(
            self._recent_store_path, str(root), self._recent, MAX_RECENT_WORKSPACES
        )
        self._workspace_info = self._with_recent(bundle.info)
        return self._workspace_info

    async def _shutdown_locked(self) -> None:
        orch, stack = self._orchestrator, self._stack
        self._switch_gen += 1
        sb = SessionBinding(agent_id="*", workspace_root=self._workspace_root, clear_history=True)
        try:
            clear_hub = lambda: self._hub.bind_session(sb, None)  # noqa: E731
            await drain_and_close_components(self._drain_gate, orch, self._policy, clear_hub, stack)
        finally:
            self._db = self._worktrees = self._worktree_ops = None
            self._board = self._slots = self._orchestrator = self._stack = None

    async def shutdown(self) -> None:
        cur = asyncio.current_task()
        if cur is not None and self._switch_owner is cur:
            await self._shutdown_locked()
            return
        async with self._switch_lock:
            await self._shutdown_locked()

    def _ensure_idle_for_switch(self) -> None:
        if self._orchestrator is not None and self._orchestrator.has_active_work:
            msg = "Cannot switch workspace while orchestrator or agents are active"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)

    def _merge_recent_list(self, items: list[str]) -> list[str]:
        active = str(self._workspace_root) if self._worktrees is not None else ""
        self._recent = merge_recent_snapshot(active, items, self._recent)
        return self._recent

    async def switch_workspace(self, repo_root: Path) -> WorkspaceInfo:
        async with self._switch_lock:
            self._ensure_idle_for_switch()
            root = await resolve_effective_root(repo_root)
            if self._worktrees is not None and root == self._workspace_root:
                self._recent = await record_recent_workspace(
                    self._recent_store_path, str(root), self._recent, MAX_RECENT_WORKSPACES
                )
                self._workspace_info = await self._worktrees.inspect_repo(self._recent)
                return self._workspace_info
            bundle = await self._build_workspace_bundle(root)
            self._switching = True
            self._switch_owner = asyncio.current_task()
            self._drain_gate.begin_drain()
            try:
                self._ensure_idle_for_switch()
                await self.shutdown()
                self._activate_bundle(bundle)
                my_gen = self._switch_gen
            except BaseException:
                await asyncio.shield(bundle.stack.aclose())
                raise
            finally:
                self._switch_owner, self._switching = None, False
                self._drain_gate.end_drain()
        recent = await record_recent_workspace(
            self._recent_store_path, str(root), self._recent, MAX_RECENT_WORKSPACES
        )
        async with self._switch_lock:
            return await self._finalize_switch_locked(bundle, my_gen, recent)

    async def _finalize_switch_locked(
        self, bundle: WorkspaceBundle, my_gen: int, recent: list[str]
    ) -> WorkspaceInfo:
        self._merge_recent_list(recent)
        if my_gen != self._switch_gen or self._worktrees is None:
            if self._workspace_info is not None:
                self._workspace_info = self._with_recent(self._workspace_info)
            return self._workspace_info or self._with_recent(bundle.info)
        next_info = self._with_recent(self._workspace_info or bundle.info)
        if self._info_seq == 0 or next_info != self._workspace_info:
            self._workspace_info = next_info
            await self._events.publish(WorkspaceChangedEvent(payload=next_info))
        return next_info

    async def health(self) -> HealthResponse:
        gen_before, seq_before, wt = self._switch_gen, self._info_seq, self._worktrees
        if self._recent_store_path is not None:
            loaded = await load_recent_workspaces(self._recent_store_path, MAX_RECENT_WORKSPACES)
            if self._switch_gen == gen_before:
                self._merge_recent_list(loaded)
        if wt is not None and self._switch_gen == gen_before:
            inspected = await wt.inspect_repo(self._recent)
            if self._switch_gen == gen_before and self._info_seq == seq_before:
                self._workspace_info = inspected
        info = self._workspace_info or WorkspaceInfo(
            repo_root=str(self._workspace_root), is_git_repo=False
        )
        active = self._orchestrator.active_agent_count if self._orchestrator else 0
        return HealthResponse(
            workspaces_count=int(self._worktrees is not None),
            total_active_agents=active,
            active_workspace_id=info.workspace_id or None,
            active_workspace=info,
            parent_pid=self._parent_pid,
        )

    async def remove_worktree(self, worktree_id: str) -> RemoveWorktreeResponse:
        return await self.worktree_ops.remove_worktree(worktree_id)
