from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from models.schemas import (
    AgentSlotState,
    ApprovalRequest,
    CliPresetId,
    DiffFileStat,
    DirectoryEntry,
    RiskLevel,
    TaskSpec,
    TaskStatus,
    WorkspaceInfo,
)


class TaskPatch(BaseModel):
    model_config = ConfigDict(frozen=True)

    title: str | None = None
    prompt: str | None = None
    verify_cmd: str | None = None
    status: TaskStatus | None = None
    assigned_agent_id: str | None = None
    worktree_id: str | None = None
    worktree_path: str | None = None
    base_commit: str | None = None
    attempt_count: int | None = None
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

    prompt: str | None = None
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
    cmd: str | None = None
    use_worktree: bool = True
    verify_cmd: str | None = None


class KillAgentResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    agent_id: str
    killed: bool


class StartOrchestratorRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    agent_ids: tuple[str, ...] = ("agent-1", "agent-2")
    preset_id: CliPresetId = CliPresetId.SHELL
    custom_cmd: str | None = None
    auto_fix: bool = True
    task_timeout_sec: float = Field(default=900.0, gt=0)
    verify_timeout_sec: float = Field(default=300.0, gt=0)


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

    agent_id: str = Field(min_length=1)
    task_id: str | None = None
    command: str = Field(min_length=1)
    cwd: str = Field(min_length=1)


class PolicyCheckResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    risk_level: RiskLevel
    allowed: bool
    reason: str


class AgentStatusEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["agent_status"] = "agent_status"
    payload: AgentSlotState


class TaskUpdatedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["task_updated"] = "task_updated"
    payload: TaskSpec


class TaskDeletedPayload(BaseModel):
    model_config = ConfigDict(frozen=True)

    task_id: str


class TaskDeletedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["task_deleted"] = "task_deleted"
    payload: TaskDeletedPayload


class ApprovalRequiredEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["approval_required"] = "approval_required"
    payload: ApprovalRequest


class ApprovalResolvedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["approval_resolved"] = "approval_resolved"
    payload: ApprovalRequest


class WorkspaceChangedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["workspace_changed"] = "workspace_changed"
    payload: WorkspaceInfo


WsEvent = Annotated[
    AgentStatusEvent
    | TaskUpdatedEvent
    | TaskDeletedEvent
    | ApprovalRequiredEvent
    | ApprovalResolvedEvent
    | WorkspaceChangedEvent,
    Field(discriminator="type"),
]


class TerminalInputFrame(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["input"] = "input"
    data: str


class TerminalResizeFrame(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["resize"] = "resize"
    cols: int = Field(gt=0)
    rows: int = Field(gt=0)


TerminalClientFrame = Annotated[
    TerminalInputFrame | TerminalResizeFrame,
    Field(discriminator="type"),
]
