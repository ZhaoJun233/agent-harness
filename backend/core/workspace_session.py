"""单仓库隔离会话容器：独占 AsyncExitStack、排空栅栏、策略网关与终端中心。"""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Callable, Sequence
from pathlib import Path

from core.board import TaskBoardService
from core.events import EventBus, EventPublisher, ScopedEventBus
from core.local_endpoint import DEFAULT_PORT
from core.open_workspaces_store import workspace_id_for_resolved
from core.orchestrator import Orchestrator
from core.policy import PolicyProxy
from core.runtime_guard import (
    RequestDrainGate,
    drain_and_close_components,
    sync_task_approval_state,
)
from core.slot_registry import SlotRegistry
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from core.worktree_service import (
    BundleBuildSpec,
    WorkspaceBundle,
    WorktreeService,
    build_workspace_bundle,
    resolve_effective_root,
)
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.schemas import GitMetadataVersion, WorkspaceInfo
from models.workspaces import WorkspaceSummary
from models.ws import WorkspaceChangedEvent


def _empty_recent() -> list[str]:
    return []


class WorkspaceSession:
    def __init__(
        self,
        repo_root: Path,
        events: EventBus,
        api_port: int = DEFAULT_PORT,
        get_recent: Callable[[], list[str]] | None = None,
    ) -> None:
        self._repo_root = repo_root
        self._bus = events
        self._api_port = api_port
        self._get_recent = get_recent or _empty_recent
        self._workspace_id = workspace_id_for_resolved(repo_root)
        self._scoped_events = ScopedEventBus(events, self._workspace_id)
        self._policy = PolicyProxy(self._scoped_events, self._sync_approval_wait, api_port=api_port)
        self._hub = TerminalHub(self._policy)
        self._drain_gate = RequestDrainGate()
        self._bundle: WorkspaceBundle | None = None
        self._info: WorkspaceInfo | None = None
        self._closing = False
        self._lifecycle_lock = asyncio.Lock()
        self._file_write_lock = threading.Lock()

    def _require_bundle(self) -> WorkspaceBundle:
        if self._closing:
            raise HarnessError(ErrorCode.CONFLICT, "Workspace is closing", HTTP_CONFLICT)
        if self._bundle is None:
            raise RuntimeError(f"WorkspaceSession {self._workspace_id} is not initialized")
        return self._bundle

    @property
    def workspace_id(self) -> str:
        return self._workspace_id

    @property
    def repo_root(self) -> Path:
        return self._repo_root

    @property
    def info(self) -> WorkspaceInfo:
        if self._info is not None:
            return self._info
        return WorkspaceInfo(
            workspace_id=self._workspace_id,
            repo_root=str(self._repo_root),
            is_git_repo=False,
        )

    @property
    def drain_gate(self) -> RequestDrainGate:
        return self._drain_gate

    @property
    def file_write_lock(self) -> threading.Lock:
        return self._file_write_lock

    @property
    def events(self) -> EventPublisher:
        return self._scoped_events

    @property
    def policy(self) -> PolicyProxy:
        return self._policy

    @property
    def terminal_hub(self) -> TerminalHub:
        return self._hub

    @property
    def worktree(self) -> WorktreeManager:
        return self._require_bundle().worktrees

    @property
    def worktree_ops(self) -> WorktreeService:
        return self._require_bundle().worktree_ops

    @property
    def board(self) -> TaskBoardService:
        return self._require_bundle().board

    @property
    def orchestrator(self) -> Orchestrator:
        return self._require_bundle().orchestrator

    @property
    def slots(self) -> SlotRegistry:
        return self._require_bundle().slots

    @property
    def has_active_work(self) -> bool:
        return self._bundle is not None and self._bundle.orchestrator.has_active_work

    @property
    def active_agent_count(self) -> int:
        return self._bundle.orchestrator.active_agent_count if self._bundle is not None else 0

    @property
    def pending_approvals_count(self) -> int:
        return len(self._policy.list_pending())

    async def _sync_approval_wait(self, agent_id: str, task_id: str | None, waiting: bool) -> None:
        if self._closing or self._bundle is None:
            return
        has_runner = agent_id in self._bundle.orchestrator.live_runner_ids
        await self._bundle.slots.sync_approval_wait(agent_id, waiting, has_runner)
        await sync_task_approval_state(self._bundle.db, self._scoped_events, task_id, waiting)

    async def _publish_workspace_if_active(
        self, expected_wt: WorktreeManager, info: WorkspaceInfo
    ) -> None:
        if self._closing or self._bundle is None or self._bundle.worktrees is not expected_wt:
            return
        stamped = self._write_metadata(info)
        await self._scoped_events.publish(WorkspaceChangedEvent(payload=stamped))

    def _write_metadata(self, info: WorkspaceInfo) -> WorkspaceInfo:
        version = self.info.metadata_version
        assert version is not None
        stamp = GitMetadataVersion(
            instance=version.instance, mount=version.mount, sequence=version.sequence + 1
        )
        self._info = info.model_copy(
            update={"workspace_id": self._workspace_id, "metadata_version": stamp}
        )
        return self._info

    async def startup(
        self, version: GitMetadataVersion, recent_snapshot: tuple[str, ...] = ()
    ) -> WorkspaceInfo:
        async with self._lifecycle_lock:
            root = await resolve_effective_root(self._repo_root)
            if root != self._repo_root:
                self._repo_root = root
                self._workspace_id = workspace_id_for_resolved(root)
                self._scoped_events = ScopedEventBus(self._bus, self._workspace_id)
                self._policy = PolicyProxy(
                    self._scoped_events, self._sync_approval_wait, api_port=self._api_port
                )
                self._hub = TerminalHub(self._policy)
            spec = BundleBuildSpec(
                effective_root=root,
                api_port=self._api_port,
                events=self._scoped_events,
                hub=self._hub,
                policy=self._policy,
                recent_snapshot=recent_snapshot,
                get_recent=self._get_recent,
                publish_workspace=self._publish_workspace_if_active,
                workspace_id=self._workspace_id,
            )
            bundle = await build_workspace_bundle(spec)
            self._bundle = bundle
            self._info = bundle.info.model_copy(
                update={"workspace_id": self._workspace_id, "metadata_version": version}
            )
            return self._info

    async def shutdown(self) -> None:
        async with self._lifecycle_lock:
            self._closing = True
            self._drain_gate.begin_drain()
            bundle = self._bundle
            orch = bundle.orchestrator if bundle is not None else None
            stack = bundle.stack if bundle is not None else None
            sb = SessionBinding(
                agent_id="*",
                workspace_root=self._repo_root,
                clear_history=True,
                close_hub=True,
            )
            try:
                await asyncio.shield(self._policy.clear_scope(close=True))
                clear_hub = lambda: self._hub.bind_session(sb, None)  # noqa: E731
                await drain_and_close_components(
                    self._drain_gate, orch, self._policy, clear_hub, stack
                )
            finally:
                self._bundle = None

    async def refresh_info(self, recent_workspaces: Sequence[str] = ()) -> WorkspaceInfo:
        if self._closing or self._bundle is None:
            return self.info
        bundle = self._bundle
        inspected = await bundle.worktrees.inspect_repo(recent_workspaces)
        if self._closing or self._bundle is not bundle:
            return self.info
        return self._write_metadata(inspected)

    def summary(self) -> WorkspaceSummary:
        info = self.info
        orch_running = (
            self._bundle.orchestrator.snapshot().orchestrator_running
            if self._bundle is not None
            else False
        )
        return WorkspaceSummary(
            workspace_id=self._workspace_id,
            repo_root=info.repo_root,
            branch=info.branch,
            head_commit=info.head_commit,
            is_git_repo=info.is_git_repo,
            metadata_version=info.metadata_version,
            active_agents=self.active_agent_count,
            orchestrator_running=orch_running,
            pending_approvals=self.pending_approvals_count,
        )
