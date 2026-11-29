"""全局体检、目录浏览、CLI 预设与多工作区打开/聚焦/关闭管理路由。"""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import APIRouter, Depends

from api.deps import RegistryDep
from api.security import verify_client_header
from core.fs_browser import browse_directory
from core.presets import list_cli_presets
from core.workspace_registry import build_health_response, build_workspaces_snapshot
from models.requests import DirectoryBrowseResponse
from models.schemas import CliPresetStatus, SafeIdStr
from models.workspaces import (
    CloseWorkspaceResponse,
    HealthResponse,
    OpenWorkspaceRequest,
    WorkspacesSnapshotResponse,
)

public_router = APIRouter(prefix="/api")
router = APIRouter(prefix="/api", dependencies=(Depends(verify_client_header),))


@public_router.get("/health", response_model=HealthResponse)
async def get_health(registry: RegistryDep) -> HealthResponse:
    return await build_health_response(registry)


@router.get("/workspace/browse", response_model=DirectoryBrowseResponse)
async def get_workspace_browse(path: str | None = None) -> DirectoryBrowseResponse:
    return await browse_directory(path)


@router.get("/presets", response_model=list[CliPresetStatus])
async def get_presets() -> list[CliPresetStatus]:
    return await asyncio.to_thread(list_cli_presets)


@router.get("/workspaces", response_model=WorkspacesSnapshotResponse)
async def get_workspaces(registry: RegistryDep) -> WorkspacesSnapshotResponse:
    return build_workspaces_snapshot(registry)


@router.post("/workspaces", response_model=WorkspacesSnapshotResponse)
async def post_workspaces(
    body: OpenWorkspaceRequest, registry: RegistryDep
) -> WorkspacesSnapshotResponse:
    return await registry.open_workspace(Path(body.repo_root))


@router.post("/workspaces/{ws_id}/focus", response_model=WorkspacesSnapshotResponse)
async def post_workspace_focus(
    ws_id: SafeIdStr, registry: RegistryDep
) -> WorkspacesSnapshotResponse:
    return await registry.focus_workspace(ws_id)


@router.delete("/workspaces/{ws_id}", response_model=CloseWorkspaceResponse)
async def delete_workspace(ws_id: SafeIdStr, registry: RegistryDep) -> CloseWorkspaceResponse:
    return await registry.close_workspace(ws_id)
