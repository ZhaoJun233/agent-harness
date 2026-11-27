"""工作区体检、目录浏览、热切仓库、CLI 预设与 Worktree Diff/合并/清理路由。"""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import APIRouter, Depends

from api.deps import OrchestratorDep, RuntimeDep, WorktreeDep, WorktreeOpsDep
from api.security import verify_client_header
from core.fs_browser import browse_directory
from core.presets import list_cli_presets
from models.requests import (
    DirectoryBrowseResponse,
    HealthResponse,
    RemoveWorktreeResponse,
    SwitchWorkspaceRequest,
    WorktreeDiffResponse,
)
from models.schemas import (
    AgentIdStr,
    CliPresetStatus,
    MergeResult,
    SafeIdStr,
    WorkspaceInfo,
)

public_router = APIRouter(prefix="/api")
router = APIRouter(prefix="/api", dependencies=(Depends(verify_client_header),))


@public_router.get("/health", response_model=HealthResponse)
async def get_health(runtime: RuntimeDep) -> HealthResponse:
    return await runtime.health()


@router.get("/workspace/browse", response_model=DirectoryBrowseResponse)
async def get_workspace_browse(path: str | None = None) -> DirectoryBrowseResponse:
    return await browse_directory(path)


@router.post("/workspace", response_model=WorkspaceInfo)
async def post_workspace(body: SwitchWorkspaceRequest, runtime: RuntimeDep) -> WorkspaceInfo:
    return await runtime.switch_workspace(Path(body.repo_root))


@router.get("/presets", response_model=list[CliPresetStatus])
async def get_presets() -> list[CliPresetStatus]:
    return await asyncio.to_thread(list_cli_presets)


@router.get("/worktrees/{worktree_id}/diff", response_model=WorktreeDiffResponse)
async def get_worktree_diff(
    worktree_id: SafeIdStr, worktree_ops: WorktreeOpsDep
) -> WorktreeDiffResponse:
    return await worktree_ops.get_diff(worktree_id)


@router.get("/agents/{agent_id}/diff", response_model=WorktreeDiffResponse)
async def get_agent_diff(
    agent_id: AgentIdStr, worktrees: WorktreeDep, orchestrator: OrchestratorDep
) -> WorktreeDiffResponse:
    target_id = agent_id
    for slot in orchestrator.snapshot().agents:
        if slot.agent_id == agent_id and slot.worktree_id:
            target_id = slot.worktree_id
            break
    return await worktrees.get_diff(target_id)


@router.post("/worktrees/{worktree_id}/merge", response_model=MergeResult)
async def post_worktree_merge(worktree_id: SafeIdStr, worktree_ops: WorktreeOpsDep) -> MergeResult:
    return await worktree_ops.merge_worktree(worktree_id)


@router.delete("/worktrees/{worktree_id}", response_model=RemoveWorktreeResponse)
async def delete_worktree(
    worktree_id: SafeIdStr, worktree_ops: WorktreeOpsDep
) -> RemoveWorktreeResponse:
    return await worktree_ops.remove_worktree(worktree_id)
