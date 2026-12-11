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
from core.workspace_metadata import WorkspaceMountClock
from core.workspace_queries import (
    build_health_response,
    build_workspaces_snapshot,
    clear_all_session_policies,
    ensure_session_idle,
    get_session_or_404,
    resolve_existing_root,
    resolve_hook_session,
    retire_workspace_session,
    saved_roots_to_restore,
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
        self._retiring: set[asyncio.Task[None]] = set()
        self._preview = PreviewProxyManager(api_port=api_port)
        self._sessions: dict[str, WorkspaceSession] = {}
        self._root_ids: dict[tuple[int, int] | str, str] = {}
        self._active_id: str | None = None
        self._recent: list[str] = []
        self._mount_clock = WorkspaceMountClock()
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

    async def _persist_open_state(self, skip: str | None = None) -> str | None:
        roots = {k: str(s.repo_root) for k, s in self._sessions.items() if k != skip}
        active = self._active_id if self._active_id in roots else next(iter(roots), None)
        state = open_store.OpenWorkspacesState(
            open_roots=tuple(roots.values()), active_root=roots.get(active) if active else None
        )
        if not await open_store.save_open_workspaces(self._open_store_path, state) and skip:
            raise HarnessError(
                ErrorCode.CONFLICT, "Unable to persist workspace close", HTTP_CONFLICT
            )
        return active

    async def _record_recent(self, repo_root: Path) -> None:
        self._recent = await record_recent_workspace(
            self._recent_store_path, str(repo_root), self._recent, MAX_RECENT_WORKSPACES
        )

    async def _open_session_unlocked(self, root: Path) -> WorkspaceSession:
        key = await asyncio.to_thread(open_store.physical_root_key, root)
        if (ws_id := self._root_ids.get(key)) is not None:
            return self._require_session(ws_id)
        at_limit = len(self._sessions) + len(self._retiring) >= MAX_OPEN_WORKSPACES
        if at_limit or workspace_id_for_resolved(root) in self._sessions:
            raise HarnessError(ErrorCode.CONFLICT, "Workspace limit or ID collision", HTTP_CONFLICT)
        session = WorkspaceSession(root, self._events, self._api_port, lambda: list(self._recent))
        await session.startup(self._mount_clock.next_mount(), tuple(self._recent))
        self._sessions[session.workspace_id] = session
        self._root_ids[key] = session.workspace_id
        return session

    def _ensure_open(self) -> None:
        if self._closed:
            msg = "Workspace registry is shutting down"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)

    async def _restore_saved_roots(self, saved_roots: tuple[str, ...], initial_root: Path) -> None:
        for root in await saved_roots_to_restore(saved_roots, initial_root):
            with suppress(HarnessError, OSError):
                await self._open_session_unlocked(root)

    def _detach_sessions(self) -> list[WorkspaceSession]:
        sessions = list(self._sessions.values())
        self._sessions.clear()
        self._root_ids.clear()
        self._active_id = None
        return sessions

    async def startup(
        self, preview_parent_origins: tuple[str, ...] | None = None
    ) -> WorkspacesSnapshotResponse:
        async with self._lock:
            try:
                if preview_parent_origins is not None:
                    self._preview = PreviewProxyManager(self._api_port, preview_parent_origins)
                self._recent = await load_recent_workspaces(
                    self._recent_store_path, MAX_RECENT_WORKSPACES
                )
                saved = await open_store.load_open_workspaces(
                    self._open_store_path, MAX_OPEN_WORKSPACES
                )
                initial_root = await resolve_effective_root(self._initial_workspace)
                await self._restore_saved_roots(saved.open_roots, initial_root)
                session = await self._open_session_unlocked(initial_root)
                self._active_id = session.workspace_id
                self._revision += 1
                await self._record_recent(session.repo_root)
                await self._persist_open_state()
                return build_workspaces_snapshot(self)
            except BaseException:
                await await_uninterruptible(shutdown_sessions(self._detach_sessions()))
                raise

    async def shutdown(self) -> None:
        async with self._lock:
            self._closed = True
            sessions = self._detach_sessions()
        await await_uninterruptible(self._finish_shutdown(sessions))

    async def _finish_shutdown(self, sessions: list[WorkspaceSession]) -> None:
        try:
            await asyncio.gather(*self._retiring, return_exceptions=True)
            await await_uninterruptible(self._preview.shutdown())
        finally:
            await await_uninterruptible(shutdown_sessions(sessions))

    async def open_workspace(self, repo_root: Path) -> WorkspacesSnapshotResponse:
        self._ensure_open()
        root = await resolve_existing_root(repo_root)
        async with self._lock:
            self._ensure_open()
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
        if session.drain_gate.is_draining:
            raise HarnessError(ErrorCode.CONFLICT, "Workspace is closing", HTTP_CONFLICT)
        return session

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
        async with self._lock:
            self._ensure_open()
            session = self._require_session(ws_id)
            ensure_session_idle(session)
            session.drain_gate.begin_drain()
        try:
            await self._preview.captures.retire(ws_id)
            if not await session.drain_gate.wait_drained():
                raise HarnessError(
                    ErrorCode.CONFLICT, "Workspace has active requests", HTTP_CONFLICT
                )
            return await await_uninterruptible(self._finish_close(ws_id, session))
        except BaseException:
            if not self._closed and self._sessions.get(ws_id) is session:
                session.drain_gate.end_drain()
            raise

    async def _finish_close(self, ws_id: str, session: WorkspaceSession) -> CloseWorkspaceResponse:
        async with self._lock:
            self._ensure_open()
            ensure_session_idle(session)
            self._active_id = await self._persist_open_state(skip=ws_id)
            del self._sessions[ws_id]
            self._root_ids = {k: v for k, v in self._root_ids.items() if v != ws_id}
            cleanup = asyncio.create_task(retire_workspace_session(self._preview, session))
            self._retiring.add(cleanup)
            cleanup.add_done_callback(self._retiring.discard)
            self._revision += 1
            snapshot = build_workspaces_snapshot(self)
        await self._events.publish(WorkspacesChangedEvent(payload=snapshot))
        await cleanup
        active_id = snapshot.active_workspace_id
        return CloseWorkspaceResponse(workspace_id=ws_id, active_workspace_id=active_id)
