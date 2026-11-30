"""内置浏览器透明代理会话、本机端口探测、CDP 状态探测与 Design Mode 批注落盘路由。"""

from __future__ import annotations

from fastapi import APIRouter, Depends

from api.deps import DesignNotesDep, RegistryDep, SessionDep
from api.security import verify_client_header
from core.cdp_browser import probe_cdp_status
from core.preview_security import probe_local_dev_ports
from models.preview import (
    CdpStatusResponse,
    ClosePreviewSessionResponse,
    CreateDesignNoteRequest,
    CreatePreviewSessionRequest,
    DesignNoteResponse,
    PreviewPortsResponse,
    PreviewSessionInfo,
)
from models.schemas import SafeIdStr

router = APIRouter(
    prefix="/api/workspaces/{ws_id}/preview",
    dependencies=(Depends(verify_client_header),),
)


@router.get("/ports", response_model=PreviewPortsResponse)
async def get_preview_ports(session: SessionDep, registry: RegistryDep) -> PreviewPortsResponse:
    _ = session
    return await probe_local_dev_ports(registry.preview.blocked_ports)


@router.get("/cdp-status", response_model=CdpStatusResponse)
async def get_cdp_status(session: SessionDep) -> CdpStatusResponse:
    _ = session
    return await probe_cdp_status()


@router.get("/sessions", response_model=list[PreviewSessionInfo])
async def get_preview_sessions(
    session: SessionDep, registry: RegistryDep
) -> list[PreviewSessionInfo]:
    return registry.preview.list_sessions(session.workspace_id)


@router.post("/sessions", response_model=PreviewSessionInfo)
async def post_preview_session(
    body: CreatePreviewSessionRequest, session: SessionDep, registry: RegistryDep
) -> PreviewSessionInfo:
    return await registry.preview.create_session(session.workspace_id, body.target_url)


@router.delete("/sessions/{session_id}", response_model=ClosePreviewSessionResponse)
async def delete_preview_session(
    session_id: SafeIdStr, session: SessionDep, registry: RegistryDep
) -> ClosePreviewSessionResponse:
    return await registry.preview.close_session(session.workspace_id, session_id)


@router.post("/design-note", response_model=DesignNoteResponse)
async def post_design_note(
    body: CreateDesignNoteRequest, notes: DesignNotesDep
) -> DesignNoteResponse:
    return await notes.create(body)
