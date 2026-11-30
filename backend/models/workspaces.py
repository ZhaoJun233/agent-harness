from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from models.schemas import GitMetadataVersion, NonBlankStr, WorkspaceInfo

MAX_WORKSPACE_PATH_LEN = 4096


class WorkspaceSummary(BaseModel):
    model_config = ConfigDict(frozen=True)

    workspace_id: str
    repo_root: str
    branch: str | None = None
    head_commit: str | None = None
    is_git_repo: bool
    metadata_version: GitMetadataVersion | None = None
    active_agents: int = 0
    orchestrator_running: bool = False
    pending_approvals: int = 0


class WorkspacesSnapshotResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    workspaces: tuple[WorkspaceSummary, ...] = ()
    active_workspace_id: str | None = None
    recent_workspaces: tuple[str, ...] = ()
    revision: int = 0


class OpenWorkspaceRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    repo_root: Annotated[NonBlankStr, Field(max_length=MAX_WORKSPACE_PATH_LEN)]


class CloseWorkspaceResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    workspace_id: str
    closed: bool = True
    active_workspace_id: str | None = None


class HealthResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: Literal["ok"] = "ok"
    app: Literal["agent-harness"] = "agent-harness"
    workspaces_count: int = 0
    total_active_agents: int = 0
    active_workspace_id: str | None = None
    active_workspace: WorkspaceInfo | None = None
    parent_pid: int | None = None
