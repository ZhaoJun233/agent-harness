"""内置浏览器预览代理会话与 Design Mode 批注契约模型。"""

from __future__ import annotations

import re
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator

from models.files import OptionalSafeId
from models.schemas import NonBlankStr

CdpCaptureStatus = Literal["skipped", "captured", "unavailable", "failed"]

MAX_URL_LEN = 2048
MAX_VIEWPORT_DIM = 16384
MAX_SCROLL_OFFSET = 1_000_000
MAX_BOUNDING_COORD = 100_000.0
MAX_FILE_NAME_LEN = 1024
MAX_COMPONENT_NAME_LEN = 256
MAX_OUTER_HTML_LEN = 8192
MAX_TEXT_SUMMARY_LEN = 2000
MAX_USER_NOTE_LEN = 8000
MAX_CONSOLE_ERRORS = 20
MAX_CONSOLE_ERROR_ITEM_LEN = 1024
MAX_COMPUTED_STYLE_ENTRIES = 40
MAX_STYLE_KEY_LEN = 64
MAX_STYLE_VALUE_LEN = 512
PAGE_URL_FORBIDDEN_RE = re.compile(r"[\x00-\x20\x7f-\x9f]")


class CreatePreviewSessionRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    target_url: Annotated[NonBlankStr, Field(max_length=MAX_URL_LEN)]


class PreviewSessionInfo(BaseModel):
    model_config = ConfigDict(frozen=True)

    session_id: str
    workspace_id: str
    target_url: str
    proxy_origin: str
    proxy_url: str
    session_token: str
    created_at: str


class ClosePreviewSessionResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    session_id: str
    closed: bool = True


class LocalPortCandidate(BaseModel):
    model_config = ConfigDict(frozen=True)

    port: int
    url: str
    label: str


class PreviewPortsResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    ports: tuple[LocalPortCandidate, ...] = ()


class CdpStatusResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    available: bool
    browser_name: str | None = None
    executable_path: str | None = None


class DesignViewport(BaseModel):
    model_config = ConfigDict(frozen=True)

    width: int = Field(ge=0, le=MAX_VIEWPORT_DIM)
    height: int = Field(ge=0, le=MAX_VIEWPORT_DIM)


class DesignBoundingRect(BaseModel):
    model_config = ConfigDict(frozen=True)

    x: float = Field(allow_inf_nan=False, ge=-MAX_BOUNDING_COORD, le=MAX_BOUNDING_COORD)
    y: float = Field(allow_inf_nan=False, ge=-MAX_BOUNDING_COORD, le=MAX_BOUNDING_COORD)
    width: float = Field(allow_inf_nan=False, ge=0.0, le=MAX_BOUNDING_COORD)
    height: float = Field(allow_inf_nan=False, ge=0.0, le=MAX_BOUNDING_COORD)


class DesignSourceHint(BaseModel):
    model_config = ConfigDict(frozen=True)

    file_name: str = Field(max_length=MAX_FILE_NAME_LEN)
    line_number: int | None = None
    column_number: int | None = None
    component_name: str | None = Field(default=None, max_length=MAX_COMPONENT_NAME_LEN)


class CreateDesignNoteRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    page_url: str = Field(default="", max_length=MAX_URL_LEN)
    viewport: DesignViewport
    selector: Annotated[NonBlankStr, Field(max_length=MAX_URL_LEN)]
    outer_html: str = Field(default="", max_length=MAX_OUTER_HTML_LEN)
    computed_styles: dict[str, str] = Field(default_factory=dict)
    bounding_rect: DesignBoundingRect
    text_summary: str = Field(default="", max_length=MAX_TEXT_SUMMARY_LEN)
    source_hint: DesignSourceHint | None = None
    console_errors: tuple[Annotated[str, Field(max_length=MAX_CONSOLE_ERROR_ITEM_LEN)], ...] = (
        Field(default=(), max_length=MAX_CONSOLE_ERRORS)
    )
    user_note: Annotated[NonBlankStr, Field(max_length=MAX_USER_NOTE_LEN)]
    session_id: OptionalSafeId = None
    include_screenshot: bool = False
    include_cdp_logs: bool = False
    scroll_x: int = Field(default=0, ge=0, le=MAX_SCROLL_OFFSET)
    scroll_y: int = Field(default=0, ge=0, le=MAX_SCROLL_OFFSET)

    @field_validator("page_url")
    @classmethod
    def _validate_page_url(cls, value: str) -> str:
        trimmed = value.strip()
        if not trimmed:
            return ""
        if PAGE_URL_FORBIDDEN_RE.search(trimmed):
            raise ValueError("page_url must not contain whitespace or control characters")
        parsed = urlsplit(trimmed)
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
            raise ValueError("page_url must be a valid http:// or https:// URL")
        return trimmed

    @field_validator("computed_styles")
    @classmethod
    def _validate_computed_styles(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > MAX_COMPUTED_STYLE_ENTRIES:
            raise ValueError(f"computed_styles exceeds {MAX_COMPUTED_STYLE_ENTRIES} entries")
        for key, item in value.items():
            if len(key) > MAX_STYLE_KEY_LEN:
                raise ValueError(f"computed_styles key exceeds {MAX_STYLE_KEY_LEN} chars")
            if len(item) > MAX_STYLE_VALUE_LEN:
                raise ValueError(f"computed_styles value exceeds {MAX_STYLE_VALUE_LEN} chars")
        return value


class DesignNoteResponse(BaseModel):
    model_config = ConfigDict(frozen=True)

    note_id: str
    rel_path: str
    terminal_prompt: str
    task_title: str
    task_prompt: str
    screenshot_rel_path: str | None = None
    cdp_console_errors: tuple[str, ...] = ()
    cdp_network_errors: tuple[str, ...] = ()
    capture_status: CdpCaptureStatus = "skipped"
    capture_warning: str | None = None
