from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

from models.schemas import NonBlankStr, SafeIdStr

MAX_FILE_PATH_LEN = 4096
MAX_WRITE_CONTENT_CHARS = 1_048_576
MAX_ETAG_LEN = 128


def _empty_to_none(value: object) -> object:
    if isinstance(value, str) and not value.strip():
        return None
    return value


OptionalSafeId = Annotated[SafeIdStr | None, BeforeValidator(_empty_to_none)]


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
    etag: str | None = None
    mtime_ns: int | None = None
    editable: bool = False
    readonly_reason: str | None = None


class WriteWorkspaceFileRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    path: Annotated[NonBlankStr, Field(max_length=MAX_FILE_PATH_LEN)]
    worktree_id: SafeIdStr | None = None
    content: str = Field(max_length=MAX_WRITE_CONTENT_CHARS)
    expected_etag: str | None = Field(default=None, max_length=MAX_ETAG_LEN)
    force_overwrite: bool = False


class WriteWorkspaceFileResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    rel_path: str
    worktree_id: str | None = None
    size: int
    line_count: int
    etag: str
    mtime_ns: int
