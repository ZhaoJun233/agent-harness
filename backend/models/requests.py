from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, model_validator

from models.schemas import (
    AgentIdStr,
    AgentSlotState,
    CliPresetId,
    DiffFileStat,
    DirectoryEntry,
    NonBlankStr,
    OrchestratorConfig,
    RiskLevel,
    SafeIdStr,
    TaskStatus,
    WorkspaceInfo,
)

MAX_PATH_STR_LEN = 4096
MAX_TITLE_LEN = 200
MAX_PROMPT_LEN = 100_000
MAX_CMD_LEN = 32_768
MAX_DEPENDS_LEN = 32


def _empty_to_none(value: object) -> object:
    if isinstance(value, str) and not value.strip():
        return None
    return value


OptionalSafeId = Annotated[SafeIdStr | None, BeforeValidator(_empty_to_none)]


class TaskPatch(BaseModel):
    model_config = ConfigDict(frozen=True)

    title: NonBlankStr | None = None
    prompt: NonBlankStr | None = None
    verify_cmd: str | None = None
    status: TaskStatus | None = None
    assigned_agent_id: SafeIdStr | None = None
    worktree_id: SafeIdStr | None = None
    worktree_path: str | None = None
    base_commit: str | None = None
    snapshot_commit: str | None = None
    attempt_count: int | None = Field(default=None, ge=0)
    summary_result: str | None = None


class HealthResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: Literal["ok"] = "ok"
    app: Literal["agent-harness"] = "agent-harness"
    workspace: WorkspaceInfo
    active_agents: int = 0
    parent_pid: int | None = None


class DirectoryBrowseResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    current_path: str
    parent_path: str | None = None
    drives: tuple[str, ...] = ()
    entries: tuple[DirectoryEntry, ...] = ()


class SwitchWorkspaceRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    repo_root: Annotated[NonBlankStr, Field(max_length=MAX_PATH_STR_LEN)]


class CreateTaskRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    title: Annotated[NonBlankStr, Field(max_length=MAX_TITLE_LEN)]
    prompt: Annotated[NonBlankStr, Field(max_length=MAX_PROMPT_LEN)]
    verify_cmd: str | None = Field(default=None, max_length=MAX_CMD_LEN)
    depends_on: tuple[SafeIdStr, ...] = Field(default=(), max_length=MAX_DEPENDS_LEN)


class RetryTaskRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    prompt: Annotated[NonBlankStr, Field(max_length=MAX_PROMPT_LEN)] | None = None
    verify_cmd: str | None = Field(default=None, max_length=MAX_CMD_LEN)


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
        has_custom = bool(self.custom_cmd and self.custom_cmd.strip())
        if self.preset_id == CliPresetId.CUSTOM and not has_custom:
            raise ValueError("custom_cmd is required when preset_id is 'custom'")
        if self.preset_id != CliPresetId.CUSTOM and has_custom:
            raise ValueError("custom_cmd is only allowed when preset_id is 'custom'")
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
    task_id: OptionalSafeId = None
    command: Annotated[NonBlankStr, Field(max_length=MAX_CMD_LEN)]
    cwd: Annotated[NonBlankStr, Field(max_length=MAX_PATH_STR_LEN)]


class PolicyCheckResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    risk_level: RiskLevel
    allowed: bool
    reason: str = ""


class WorkspaceFileEntry(BaseModel):
    model_config = ConfigDict(frozen=True)

    name: str
    rel_path: str
    is_dir: bool
    size: int = 0
    is_sensitive: bool = False
    is_ignored: bool = False


class WorkspaceFilesResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    root_label: str
    worktree_id: str | None = None
    current_rel_path: str = ""
    entries: tuple[WorkspaceFileEntry, ...] = ()


class WorkspaceFilePreviewResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    rel_path: str
    worktree_id: str | None = None
    size: int
    line_count: int
    is_binary: bool = False
    redacted: bool = False
    truncated: bool = False
    language_hint: str
    content: str | None = None
