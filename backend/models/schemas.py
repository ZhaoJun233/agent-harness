from __future__ import annotations

import sys
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

from models.design_assets import DesignAssets

SAFE_ID_PATTERN = r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$"
MAX_TIMEOUT_SEC = 86_400.0
WIN_RESERVED_DEVICE_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)


def _require_non_blank(value: str) -> str:
    if not value.strip():
        raise ValueError("Value must not be empty or whitespace-only")
    return value


def _validate_safe_id(value: str) -> str:
    if value.upper() in WIN_RESERVED_DEVICE_NAMES:
        raise ValueError(f"Reserved device name is not allowed as ID: '{value}'")
    return value


def normalize_id_key(value: str) -> str:
    return value.casefold() if sys.platform in {"win32", "darwin"} else value


SafeIdStr = Annotated[str, Field(pattern=SAFE_ID_PATTERN), AfterValidator(_validate_safe_id)]
AgentIdStr = SafeIdStr
NonBlankStr = Annotated[str, Field(min_length=1), AfterValidator(_require_non_blank)]


class TaskStatus(StrEnum):
    PENDING = "PENDING"
    RUNNING = "RUNNING"
    WAITING_APPROVAL = "WAITING_APPROVAL"
    VERIFYING = "VERIFYING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"


class AgentStatus(StrEnum):
    IDLE = "IDLE"
    RUNNING = "RUNNING"
    WAITING_APPROVAL = "WAITING_APPROVAL"
    VERIFYING = "VERIFYING"
    STOPPED = "STOPPED"
    FAILED = "FAILED"


class RiskLevel(StrEnum):
    SAFE = "SAFE"
    REQUIRES_APPROVAL = "REQUIRES_APPROVAL"
    BLOCKED = "BLOCKED"


class CliPresetId(StrEnum):
    CLAUDE = "claude"
    CODEX = "codex"
    GEMINI = "gemini"
    SHELL = "shell"
    CUSTOM = "custom"


class TaskSpec(BaseModel):
    model_config = ConfigDict(frozen=True)

    design_assets: DesignAssets | None = None

    task_id: str
    title: str
    prompt: str
    verify_cmd: str | None = None
    depends_on: tuple[str, ...] = ()
    status: TaskStatus = TaskStatus.PENDING
    assigned_agent_id: str | None = None
    worktree_id: str | None = None
    worktree_path: str | None = None
    base_commit: str | None = None
    snapshot_commit: str | None = None
    attempt_count: int = 0
    summary_result: str | None = None
    created_at: str
    updated_at: str


class WorktreeInfo(BaseModel):
    model_config = ConfigDict(frozen=True)

    worktree_id: str
    branch: str
    worktree_path: str
    base_commit: str
    grafted_paths: tuple[str, ...] = ()


class DiffFileStat(BaseModel):
    model_config = ConfigDict(frozen=True)

    path: str
    additions: int
    deletions: int
    status: Literal["modified", "added", "deleted", "renamed"] = "modified"


class MergeResult(BaseModel):
    model_config = ConfigDict(frozen=True)

    worktree_id: str
    merged: bool
    target_branch: str
    merge_commit: str | None = None
    detail: str


class AgentSlotState(BaseModel):
    model_config = ConfigDict(frozen=True)

    agent_id: str
    status: AgentStatus = AgentStatus.IDLE
    pid: int | None = None
    current_task_id: str | None = None
    preset_id: CliPresetId = CliPresetId.SHELL
    worktree_id: str | None = None
    worktree_path: str | None = None
    last_error: str | None = None


class ApprovalRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    request_id: str
    agent_id: str
    task_id: str | None = None
    action_type: str
    command: str
    cwd: str
    reason: str
    approved: bool | None = None
    allow_task_similar: bool = False
    created_at: str


MetadataCounter = Annotated[int, Field(strict=True, gt=0, le=2**53 - 1)]


class GitMetadataVersion(BaseModel):
    model_config = ConfigDict(frozen=True)

    instance: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
    mount: MetadataCounter
    sequence: MetadataCounter


class WorkspaceInfo(BaseModel):
    model_config = ConfigDict(frozen=True)

    workspace_id: str = ""
    repo_root: str
    branch: str | None = None
    head_commit: str | None = None
    is_git_repo: bool
    metadata_version: GitMetadataVersion | None = None
    recent_workspaces: tuple[str, ...] = ()


class DirectoryEntry(BaseModel):
    model_config = ConfigDict(frozen=True)

    name: str
    path: str
    is_git_repo: bool = False


class CliPresetStatus(BaseModel):
    model_config = ConfigDict(frozen=True)

    preset_id: CliPresetId
    label: str
    executable: str
    available: bool
    resolved_path: str | None = None


class OrchestratorConfig(BaseModel):
    model_config = ConfigDict(frozen=True)

    agent_ids: tuple[AgentIdStr, ...] = Field(
        default=("agent-1", "agent-2"), min_length=1, max_length=4
    )
    preset_id: CliPresetId = CliPresetId.CLAUDE
    custom_cmd: str | None = None
    auto_fix: bool = True
    task_timeout_sec: float = Field(default=900.0, gt=0, le=MAX_TIMEOUT_SEC, allow_inf_nan=False)
    verify_timeout_sec: float = Field(default=300.0, gt=0, le=MAX_TIMEOUT_SEC, allow_inf_nan=False)

    @model_validator(mode="after")
    def _validate_config(self) -> OrchestratorConfig:
        if len(set(self.agent_ids)) != len(self.agent_ids):
            raise ValueError("agent_ids must contain unique slot identifiers")
        if self.preset_id == CliPresetId.SHELL:
            raise ValueError(
                "Interactive 'shell' preset is for manual terminals only; "
                "use claude, codex, gemini, or custom for automated orchestration"
            )
        has_custom = bool(self.custom_cmd and self.custom_cmd.strip())
        if self.preset_id == CliPresetId.CUSTOM and not has_custom:
            raise ValueError("custom_cmd is required when preset_id is 'custom'")
        if self.preset_id != CliPresetId.CUSTOM and has_custom:
            raise ValueError("custom_cmd is only allowed when preset_id is 'custom'")
        return self
