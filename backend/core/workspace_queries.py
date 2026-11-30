"""多工作区快照、体检聚合、策略批量清理与 Hook 会话定位纯函数。"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path
from typing import Protocol

from core.git_ops import resolve_git_toplevel
from core.open_workspaces_store import MAX_OPEN_WORKSPACES, physical_root_key
from core.preview_proxy import PreviewProxyManager
from core.recent_store import load_recent_workspaces
from core.runtime_guard import MAX_RECENT_WORKSPACES, merge_recent_snapshot
from core.workspace_session import WorkspaceSession
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.workspaces import HealthResponse, WorkspacesSnapshotResponse


class RegistryView(Protocol):
    @property
    def parent_pid(self) -> int | None: ...

    @property
    def active_workspace_id(self) -> str | None: ...

    @property
    def sessions(self) -> tuple[WorkspaceSession, ...]: ...

    @property
    def recent_workspaces(self) -> tuple[str, ...]: ...

    @property
    def recent_store_path(self) -> Path | None: ...

    @property
    def revision(self) -> int: ...


def get_session_or_404(registry: RegistryView, ws_id: str) -> WorkspaceSession:
    session = next((s for s in registry.sessions if s.workspace_id == ws_id), None)
    if session is None:
        raise HarnessError(ErrorCode.NOT_FOUND, f"Workspace not found: {ws_id}", HTTP_NOT_FOUND)
    return session


def build_workspaces_snapshot(registry: RegistryView) -> WorkspacesSnapshotResponse:
    return WorkspacesSnapshotResponse(
        workspaces=tuple(session.summary() for session in registry.sessions),
        active_workspace_id=registry.active_workspace_id,
        recent_workspaces=registry.recent_workspaces,
        revision=registry.revision,
    )


async def build_health_response(registry: RegistryView) -> HealthResponse:
    sessions = registry.sessions
    active_id = registry.active_workspace_id
    active_session = next((s for s in sessions if s.workspace_id == active_id), None)
    recent = list(registry.recent_workspaces)
    if registry.recent_store_path is not None:
        loaded = await load_recent_workspaces(registry.recent_store_path, MAX_RECENT_WORKSPACES)
        active_root = str(active_session.repo_root) if active_session is not None else ""
        recent = merge_recent_snapshot(active_root, loaded, recent)
    active_info = await active_session.refresh_info(recent) if active_session is not None else None
    return HealthResponse(
        workspaces_count=len(sessions),
        total_active_agents=sum(s.active_agent_count for s in sessions),
        active_workspace_id=active_id,
        active_workspace=active_info,
        parent_pid=registry.parent_pid,
    )


async def clear_all_session_policies(registry: RegistryView) -> None:
    if registry.sessions:
        await asyncio.gather(
            *(s.policy.clear_scope() for s in registry.sessions), return_exceptions=True
        )


def resolve_hook_session(
    registry: RegistryView, workspace_id: str | None
) -> WorkspaceSession | None:
    target_id = workspace_id or registry.active_workspace_id
    if not target_id:
        return None
    return next((s for s in registry.sessions if s.workspace_id == target_id), None)


UNC_PATH_PREFIXES = ("\\\\", "//", "\\/", "/\\")


def _reject_unc_path(path: Path) -> None:
    raw = str(path)
    if raw.startswith(UNC_PATH_PREFIXES):
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR, f"UNC network workspace path is not allowed: {raw}"
        )


async def resolve_existing_root(candidate: Path) -> Path:
    _reject_unc_path(candidate)
    resolved = await asyncio.to_thread(candidate.resolve)
    _reject_unc_path(resolved)
    if not await asyncio.to_thread(resolved.is_dir):
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Workspace directory not found: {resolved}", HTTP_NOT_FOUND
        )
    return await resolve_git_toplevel(resolved) or resolved


async def resolve_unique_saved_roots(
    saved_roots: tuple[str, ...],
) -> dict[tuple[int, int] | str, Path]:
    deduped: dict[tuple[int, int] | str, Path] = {}
    for raw in saved_roots:
        with suppress(HarnessError, OSError):
            resolved = await resolve_existing_root(Path(raw))
            deduped.setdefault(await asyncio.to_thread(physical_root_key, resolved), resolved)
    return deduped


async def shutdown_sessions(sessions: list[WorkspaceSession]) -> None:
    await asyncio.gather(*(s.shutdown() for s in sessions), return_exceptions=True)


async def retire_workspace_session(preview: PreviewProxyManager, session: WorkspaceSession) -> None:
    try:
        await preview.close_workspace_sessions(session.workspace_id)
    finally:
        await session.shutdown()


async def saved_roots_to_restore(saved: tuple[str, ...], initial_root: Path) -> list[Path]:
    roots = await resolve_unique_saved_roots(saved)
    initial = await asyncio.to_thread(physical_root_key, initial_root)
    limit = MAX_OPEN_WORKSPACES if initial in roots else MAX_OPEN_WORKSPACES - 1
    return list(roots.values())[:limit]


def ensure_session_idle(session: WorkspaceSession) -> None:
    if session.has_active_work:
        msg = "Cannot close workspace while orchestrator or agents are active"
        raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
