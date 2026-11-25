from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from models.schemas import (
    AgentIdStr,
    AgentSlotState,
    CliPresetId,
    DiffFileStat,
    DirectoryEntry,
    OrchestratorConfig,
    RiskLevel,
    TaskStatus,
    WorkspaceInfo,
)


class TaskPatch(BaseModel):
    model_config = ConfigDict(frozen=True)

    title: str | None = Field(default=None, min_length=1)
    prompt: str | None = Field(default=None, min_length=1)
    verify_cmd: str | None = None
    status: TaskStatus | None = None
    assigned_agent_id: str | None = None
    worktree_id: str | None = None
    worktree_path: str | None = None
    base_commit: str | None = None
    attempt_count: int | None = Field(default=None, ge=0)
    summary_result: str | None = None


class HealthResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: Literal["ok"] = "ok"
    app: Literal["agent-harness"] = "agent-harness"
    workspace: WorkspaceInfo
    active_agents: int = 0


class DirectoryBrowseResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    current_path: str
    parent_path: str | None = None
    drives: tuple[str, ...] = ()
    entries: tuple[DirectoryEntry, ...] = ()


class SwitchWorkspaceRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    repo_root: str = Field(min_length=1)


class CreateTaskRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    title: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    verify_cmd: str | None = None
    depends_on: tuple[str, ...] = ()


class RetryTaskRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    prompt: str | None = Field(default=None, min_length=1)
    verify_cmd: str | None = None


class DeleteTaskResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    task_id: str
    deleted: bool = True


class TaskLogResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    task_id: str
    log: str


class AgentsSnapshotResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    orchestrator_running: bool
    auto_fix_enabled: bool
    agents: tuple[AgentSlotState, ...]


class StartAgentRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    preset_id: CliPresetId = CliPresetId.SHELL
    custom_cmd: str | None = None
    use_worktree: bool = True
    verify_cmd: str | None = None

    @model_validator(mode="after")
    def _validate_custom_cmd(self) -> StartAgentRequest:
        if self.preset_id == CliPresetId.CUSTOM and not (
            self.custom_cmd and self.custom_cmd.strip()
        ):
            raise ValueError("custom_cmd is required when preset_id is 'custom'")
        return self


class KillAgentResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    agent_id: str
    killed: bool


StartOrchestratorRequest = OrchestratorConfig


class OrchestratorStateResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    orchestrator_running: bool
    auto_fix_enabled: bool
    active_agent_ids: tuple[str, ...]


class WorktreeDiffResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    worktree_id: str
    base_commit: str | None = None
    diff: str
    files: tuple[DiffFileStat, ...] = ()


class RemoveWorktreeResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    worktree_id: str
    removed: bool = True


class ResolveApprovalRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    approved: bool
    allow_task_similar: bool = False


class PolicyCheckRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    agent_id: AgentIdStr
    task_id: str | None = None
    command: str = Field(min_length=1)
    cwd: str = Field(min_length=1)


class PolicyCheckResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    risk_level: RiskLevel
    allowed: bool
    reason: str = ""
