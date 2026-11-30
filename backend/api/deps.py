"""FastAPI 路由窄接口依赖注入别名（严格隔离 db 与系统底层模块）。"""

from __future__ import annotations

from collections.abc import AsyncGenerator
from typing import Annotated

from fastapi import Depends, Request

from core.board import TaskBoardService
from core.design_note_service import DesignNoteService
from core.events import EventBus
from core.orchestrator import Orchestrator
from core.policy import PolicyProxy
from core.workspace_registry import WorkspaceRegistry, get_session_or_404
from core.workspace_session import WorkspaceSession
from core.worktree import WorktreeManager
from core.worktree_service import WorktreeService
from models.schemas import SafeIdStr


def get_registry(request: Request) -> WorkspaceRegistry:
    registry: WorkspaceRegistry = request.app.state.registry
    return registry


RegistryDep = Annotated[WorkspaceRegistry, Depends(get_registry)]


async def get_tracked_session(
    ws_id: SafeIdStr,
    registry: RegistryDep,
) -> AsyncGenerator[WorkspaceSession, None]:
    session = get_session_or_404(registry, ws_id)
    async with session.drain_gate.track():
        yield session


SessionDep = Annotated[WorkspaceSession, Depends(get_tracked_session)]


def get_design_notes(session: SessionDep, registry: RegistryDep) -> DesignNoteService:
    return DesignNoteService(session.repo_root, session.workspace_id, registry.preview)


DesignNotesDep = Annotated[DesignNoteService, Depends(get_design_notes)]


def get_board(session: SessionDep) -> TaskBoardService:
    return session.board


def get_orchestrator(session: SessionDep) -> Orchestrator:
    return session.orchestrator


def get_worktrees(session: SessionDep) -> WorktreeManager:
    return session.worktree


def get_worktree_ops(session: SessionDep) -> WorktreeService:
    return session.worktree_ops


def get_policy(session: SessionDep) -> PolicyProxy:
    return session.policy


def get_events(registry: RegistryDep) -> EventBus:
    return registry.events


BoardDep = Annotated[TaskBoardService, Depends(get_board)]
OrchestratorDep = Annotated[Orchestrator, Depends(get_orchestrator)]
WorktreeDep = Annotated[WorktreeManager, Depends(get_worktrees)]
WorktreeOpsDep = Annotated[WorktreeService, Depends(get_worktree_ops)]
PolicyDep = Annotated[PolicyProxy, Depends(get_policy)]
EventBusDep = Annotated[EventBus, Depends(get_events)]
