from __future__ import annotations

from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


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


class WorkspaceInfo(BaseModel):
    model_config = ConfigDict(frozen=True)

    repo_root: str
    branch: str | None = None
    head_commit: str | None = None
    is_git_repo: bool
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

    agent_ids: tuple[str, ...] = Field(default=("agent-1", "agent-2"), min_length=1, max_length=4)
    preset_id: CliPresetId = CliPresetId.SHELL
    custom_cmd: str | None = None
    auto_fix: bool = True
    task_timeout_sec: float = Field(default=900.0, gt=0)
    verify_timeout_sec: float = Field(default=300.0, gt=0)
