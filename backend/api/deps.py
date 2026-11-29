"""FastAPI 路由窄接口依赖注入别名（严格隔离 db 与系统底层模块）。"""

from __future__ import annotations

from collections.abc import AsyncGenerator
from typing import Annotated

from fastapi import Depends, Request

from core.board import TaskBoardService
from core.events import EventBus
from core.orchestrator import Orchestrator
from core.policy import PolicyProxy
from core.runtime import WorkspaceRuntime
from core.terminal_hub import TerminalHub
from core.worktree import WorktreeManager
from core.worktree_service import WorktreeService


def get_runtime(request: Request) -> WorkspaceRuntime:
    runtime: WorkspaceRuntime = request.app.state.runtime
    return runtime


async def _track_runtime_request(
    runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)],
) -> AsyncGenerator[None, None]:
    async with runtime.drain_gate.track():
        yield


def get_board(runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)]) -> TaskBoardService:
    return runtime.board


def _tracked_board(
    runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)],
    _: Annotated[None, Depends(_track_runtime_request)],
) -> TaskBoardService:
    return runtime.board


def get_orchestrator(runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)]) -> Orchestrator:
    return runtime.orchestrator


def _tracked_orchestrator(
    runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)],
    _: Annotated[None, Depends(_track_runtime_request)],
) -> Orchestrator:
    return runtime.orchestrator


def get_worktrees(runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)]) -> WorktreeManager:
    return runtime.worktree


def _tracked_worktrees(
    runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)],
    _: Annotated[None, Depends(_track_runtime_request)],
) -> WorktreeManager:
    return runtime.worktree


def get_worktree_ops(runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)]) -> WorktreeService:
    return runtime.worktree_ops


def _tracked_worktree_ops(
    runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)],
    _: Annotated[None, Depends(_track_runtime_request)],
) -> WorktreeService:
    return runtime.worktree_ops


def get_policy(runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)]) -> PolicyProxy:
    return runtime.policy


def get_terminal_hub(runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)]) -> TerminalHub:
    return runtime.terminal_hub


def get_events(runtime: Annotated[WorkspaceRuntime, Depends(get_runtime)]) -> EventBus:
    return runtime.events


RuntimeDep = Annotated[WorkspaceRuntime, Depends(get_runtime)]
BoardDep = Annotated[TaskBoardService, Depends(_tracked_board)]
OrchestratorDep = Annotated[Orchestrator, Depends(_tracked_orchestrator)]
WorktreeDep = Annotated[WorktreeManager, Depends(_tracked_worktrees)]
WorktreeOpsDep = Annotated[WorktreeService, Depends(_tracked_worktree_ops)]
PolicyDep = Annotated[PolicyProxy, Depends(get_policy)]
TerminalHubDep = Annotated[TerminalHub, Depends(get_terminal_hub)]
EventBusDep = Annotated[EventBus, Depends(get_events)]
