"""工作区作用域内的只读文件预览与 Worktree Diff/合并/清理路由。"""

from __future__ import annotations

from fastapi import APIRouter, Depends

from api.deps import OrchestratorDep, SessionDep, WorktreeDep, WorktreeOpsDep
from api.security import verify_client_header
from core.workspace_file_write import write_workspace_file
from core.workspace_files import list_workspace_files, read_workspace_file
from models.files import (
    WorkspaceFilePreviewResponse,
    WorkspaceFilesResponse,
    WriteWorkspaceFileRequest,
    WriteWorkspaceFileResponse,
)
from models.requests import RemoveWorktreeResponse, WorktreeDiffResponse
from models.schemas import AgentIdStr, MergeResult, SafeIdStr

router = APIRouter(
    prefix="/api/workspaces/{ws_id}",
    dependencies=(Depends(verify_client_header),),
)


@router.get("/files", response_model=WorkspaceFilesResponse)
async def get_workspace_files(
    worktrees: WorktreeDep, path: str = "", worktree_id: SafeIdStr | None = None
) -> WorkspaceFilesResponse:
    return await list_workspace_files(worktrees.repo_root, path, worktree_id)


@router.get("/file", response_model=WorkspaceFilePreviewResponse)
async def get_workspace_file(
    path: str, worktrees: WorktreeDep, worktree_id: SafeIdStr | None = None
) -> WorkspaceFilePreviewResponse:
    return await read_workspace_file(worktrees.repo_root, path, worktree_id)


@router.put("/file", response_model=WriteWorkspaceFileResponse)
async def put_workspace_file(
    body: WriteWorkspaceFileRequest, session: SessionDep
) -> WriteWorkspaceFileResponse:
    worktrees = session.worktree
    async with worktrees.repo_lock:
        return await write_workspace_file(worktrees.repo_root, body, session.file_write_lock)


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
