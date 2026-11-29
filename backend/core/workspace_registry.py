"""多工作区并发常驻注册表：统一托管 N 个独立 WorkspaceSession 与焦点切换。"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path

from core import open_workspaces_store as open_store
from core.events import EventBus
from core.local_endpoint import DEFAULT_PORT
from core.open_workspaces_store import MAX_OPEN_WORKSPACES, workspace_id_for_resolved
from core.preview_proxy import PreviewProxyManager
from core.recent_store import load_recent_workspaces, record_recent_workspace
from core.runtime_guard import MAX_RECENT_WORKSPACES, await_uninterruptible
from core.workspace_queries import (
    build_health_response,
    build_workspaces_snapshot,
    clear_all_session_policies,
    get_session_or_404,
    resolve_existing_root,
    resolve_hook_session,
    resolve_unique_saved_roots,
    shutdown_sessions,
)
from core.workspace_session import WorkspaceSession
from core.worktree_service import resolve_effective_root
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.workspaces import CloseWorkspaceResponse, WorkspacesSnapshotResponse
from models.ws import WorkspacesChangedEvent

__all__ = (
    "WorkspaceRegistry",
    "build_health_response",
    "build_workspaces_snapshot",
    "clear_all_session_policies",
    "get_session_or_404",
    "resolve_hook_session",
)


class WorkspaceRegistry:
    def __init__(
        self,
        initial_workspace: Path,
        api_port: int = DEFAULT_PORT,
        parent_pid: int | None = None,
        recent_store_path: Path | None = None,
    ) -> None:
        self._initial_workspace, self._api_port = initial_workspace, api_port
        self._parent_pid, self._recent_store_path = parent_pid, recent_store_path
        self._open_store_path = open_store.open_store_path_for(recent_store_path)
        self._events, self._lock = EventBus(), asyncio.Lock()
        self._preview = PreviewProxyManager(api_port=api_port)
        self._sessions: dict[str, WorkspaceSession] = {}
        self._active_id: str | None = None
        self._recent: list[str] = []
        self._revision, self._closed = 0, False

    @property
    def preview(self) -> PreviewProxyManager:
        return self._preview

    @property
    def parent_pid(self) -> int | None:
        return self._parent_pid

    @property
    def events(self) -> EventBus:
        return self._events

    @property
    def active_workspace_id(self) -> str | None:
        return self._active_id

    @property
    def sessions(self) -> tuple[WorkspaceSession, ...]:
        return tuple(self._sessions.values())

    @property
    def recent_workspaces(self) -> tuple[str, ...]:
        return tuple(self._recent)

    @property
    def recent_store_path(self) -> Path | None:
        return self._recent_store_path

    @property
    def revision(self) -> int:
        return self._revision

    async def _persist_open_state(self) -> None:
        active_sess = self._sessions.get(self._active_id) if self._active_id else None
        state = open_store.OpenWorkspacesState(
            open_roots=tuple(str(s.repo_root) for s in self._sessions.values()),
            active_root=str(active_sess.repo_root) if active_sess is not None else None,
        )
        await open_store.save_open_workspaces(self._open_store_path, state, MAX_OPEN_WORKSPACES)

    async def _record_recent(self, repo_root: Path) -> None:
        self._recent = await record_recent_workspace(
            self._recent_store_path, str(repo_root), self._recent, MAX_RECENT_WORKSPACES
        )

    async def _open_session_unlocked(self, root: Path) -> WorkspaceSession:
        session = WorkspaceSession(root, self._events, self._api_port, lambda: list(self._recent))
        await session.startup(tuple(self._recent))
        self._sessions[session.workspace_id] = session
        return session

    def _ensure_open(self) -> None:
        if self._closed:
            msg = "Workspace registry is shutting down"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)

    async def _restore_saved_roots(self, saved_roots: tuple[str, ...], initial_id: str) -> None:
        deduped = await resolve_unique_saved_roots(saved_roots)
        limit = MAX_OPEN_WORKSPACES if initial_id in deduped else MAX_OPEN_WORKSPACES - 1
        for ws_id, root in list(deduped.items())[:limit]:
            if ws_id not in self._sessions:
                with suppress(HarnessError, OSError):
                    await self._open_session_unlocked(root)

    async def _cleanup_sessions_unlocked(self) -> None:
        sessions = list(self._sessions.values())
        self._sessions.clear()
        self._active_id = None
        if sessions:
            await await_uninterruptible(shutdown_sessions(sessions))

    async def startup(
        self, preview_parent_origins: tuple[str, ...] | None = None
    ) -> WorkspacesSnapshotResponse:
        async with self._lock:
            try:
                if preview_parent_origins is not None:
                    self._preview = PreviewProxyManager(self._api_port, preview_parent_origins)
                if self._recent_store_path is not None:
                    self._recent = await load_recent_workspaces(
                        self._recent_store_path, MAX_RECENT_WORKSPACES
                    )
                saved = await open_store.load_open_workspaces(
                    self._open_store_path, MAX_OPEN_WORKSPACES
                )
                initial_root = await resolve_effective_root(self._initial_workspace)
                initial_id = workspace_id_for_resolved(initial_root)
                await self._restore_saved_roots(saved.open_roots, initial_id)
                session = self._sessions.get(initial_id)
                if session is None:
                    session = await self._open_session_unlocked(initial_root)
                self._active_id = session.workspace_id
                self._revision += 1
                await self._record_recent(session.repo_root)
                await self._persist_open_state()
                return build_workspaces_snapshot(self)
            except BaseException:
                await self._cleanup_sessions_unlocked()
                raise

    async def shutdown(self) -> None:
        async with self._lock:
            self._closed = True
            sessions = list(self._sessions.values())
            self._sessions.clear()
            self._active_id = None
        try:
            await await_uninterruptible(self._preview.shutdown())
        finally:
            if sessions:
                await await_uninterruptible(shutdown_sessions(sessions))

    async def open_workspace(self, repo_root: Path) -> WorkspacesSnapshotResponse:
        self._ensure_open()
        root = await resolve_existing_root(repo_root)
        ws_id = workspace_id_for_resolved(root)
        async with self._lock:
            self._ensure_open()
            session = self._sessions.get(ws_id)
            if session is None:
                if len(self._sessions) >= MAX_OPEN_WORKSPACES:
                    msg = f"Maximum open workspaces ({MAX_OPEN_WORKSPACES}) reached"
                    raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
                session = await self._open_session_unlocked(root)
            self._active_id = session.workspace_id
            self._revision += 1
            await self._record_recent(session.repo_root)
            await self._persist_open_state()
            snapshot = build_workspaces_snapshot(self)
        await self._events.publish(WorkspacesChangedEvent(payload=snapshot))
        return snapshot

    def _require_session(self, ws_id: str) -> WorkspaceSession:
        session = self._sessions.get(ws_id)
        if session is None:
            raise HarnessError(ErrorCode.NOT_FOUND, f"Workspace not found: {ws_id}", HTTP_NOT_FOUND)
        return session

    def _ensure_session_idle(self, session: WorkspaceSession, ws_id: str) -> None:
        if session.has_active_work:
            msg = f"Cannot close workspace '{ws_id}' while orchestrator or agents are active"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)

    async def _teardown_and_persist(self, ws_id: str, session: WorkspaceSession) -> None:
        try:
            await self._preview.close_workspace_sessions(ws_id)
            await session.shutdown()
        finally:
            await self._persist_open_state()

    async def focus_workspace(self, ws_id: str) -> WorkspacesSnapshotResponse:
        async with self._lock:
            self._ensure_open()
            session = self._require_session(ws_id)
            self._active_id = ws_id
            self._revision += 1
            await self._record_recent(session.repo_root)
            await self._persist_open_state()
            snapshot = build_workspaces_snapshot(self)
        await self._events.publish(WorkspacesChangedEvent(payload=snapshot))
        return snapshot

    async def close_workspace(self, ws_id: str) -> CloseWorkspaceResponse:
        snapshot: WorkspacesSnapshotResponse | None = None
        next_active: str | None = None
        try:
            async with self._lock:
                self._ensure_open()
                session = self._require_session(ws_id)
                self._ensure_session_idle(session, ws_id)
                session.drain_gate.begin_drain()
                try:
                    await session.drain_gate.wait_drained()
                    self._ensure_session_idle(session, ws_id)
                except BaseException:
                    session.drain_gate.end_drain()
                    raise
                self._sessions.pop(ws_id, None)
                if self._active_id == ws_id:
                    self._active_id = next(iter(self._sessions), None)
                self._revision += 1
                next_active, snapshot = self._active_id, build_workspaces_snapshot(self)
                await await_uninterruptible(self._teardown_and_persist(ws_id, session))
        finally:
            if snapshot is not None:
                await await_uninterruptible(
                    self._events.publish(WorkspacesChangedEvent(payload=snapshot))
                )
        return CloseWorkspaceResponse(
            workspace_id=ws_id, closed=True, active_workspace_id=next_active
        )
