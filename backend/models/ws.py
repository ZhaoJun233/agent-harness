from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from models.schemas import AgentSlotState, ApprovalRequest, TaskSpec, WorkspaceInfo
from models.workspaces import WorkspacesSnapshotResponse

MAX_TERMINAL_DIM = 1000
MAX_TERMINAL_INPUT_CHARS = 65_536


class AgentStatusEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["agent_status"] = "agent_status"
    workspace_id: str = ""
    payload: AgentSlotState


class TaskUpdatedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["task_updated"] = "task_updated"
    workspace_id: str = ""
    payload: TaskSpec


class TaskDeletedPayload(BaseModel):
    model_config = ConfigDict(frozen=True)

    task_id: str


class TaskDeletedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["task_deleted"] = "task_deleted"
    workspace_id: str = ""
    payload: TaskDeletedPayload


class ApprovalRequiredEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["approval_required"] = "approval_required"
    workspace_id: str = ""
    payload: ApprovalRequest


class ApprovalResolvedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["approval_resolved"] = "approval_resolved"
    workspace_id: str = ""
    payload: ApprovalRequest


class WorkspaceChangedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["workspace_changed"] = "workspace_changed"
    workspace_id: str = ""
    payload: WorkspaceInfo


class WorkspacesChangedEvent(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["workspaces_changed"] = "workspaces_changed"
    payload: WorkspacesSnapshotResponse


WsEvent = Annotated[
    AgentStatusEvent
    | TaskUpdatedEvent
    | TaskDeletedEvent
    | ApprovalRequiredEvent
    | ApprovalResolvedEvent
    | WorkspaceChangedEvent
    | WorkspacesChangedEvent,
    Field(discriminator="type"),
]


class TerminalInputFrame(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["input"] = "input"
    data: str = Field(max_length=MAX_TERMINAL_INPUT_CHARS)


class TerminalResizeFrame(BaseModel):
    model_config = ConfigDict(frozen=True)

    type: Literal["resize"] = "resize"
    cols: int = Field(gt=0, le=MAX_TERMINAL_DIM)
    rows: int = Field(gt=0, le=MAX_TERMINAL_DIM)


TerminalClientFrame = Annotated[
    TerminalInputFrame | TerminalResizeFrame,
    Field(discriminator="type"),
]
