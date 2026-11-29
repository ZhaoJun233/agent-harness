"""Design Mode 批注原子落盘与单行终端指令净化。"""

from __future__ import annotations

import asyncio
import os
import re
from contextlib import suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

from core.git_ops import ensure_harness_excluded
from models.errors import HTTP_FORBIDDEN, HTTP_INTERNAL_ERROR, ErrorCode, HarnessError
from models.preview import (
    MAX_COMPONENT_NAME_LEN,
    MAX_FILE_NAME_LEN,
    MAX_STYLE_KEY_LEN,
    MAX_STYLE_VALUE_LEN,
    MAX_TEXT_SUMMARY_LEN,
    MAX_URL_LEN,
    CreateDesignNoteRequest,
    DesignNoteResponse,
    DesignSourceHint,
)

if TYPE_CHECKING:
    from core.cdp_capture import CdpCaptureOutcome

ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
WHITESPACE_RE = re.compile(r"\s+")
BACKTICK_RUN_RE = re.compile(r"`+")
TEMP_FILE_MODE = 0o600
MAX_TASK_TITLE_LEN = 120
MAX_TERMINAL_SELECTOR_LEN = 96
MAX_TERMINAL_NOTE_LEN = 200
MAX_CONSOLE_ERROR_LINE_LEN = 400


def sanitize_single_line(text: str, max_len: int) -> str:
    stripped = ANSI_ESCAPE_RE.sub(" ", text)
    cleaned = CONTROL_CHARS_RE.sub(" ", stripped)
    collapsed = WHITESPACE_RE.sub(" ", cleaned).strip()
    if len(collapsed) <= max_len:
        return collapsed
    return collapsed[: max_len - 3].rstrip() + "..."


def _sanitize_md_inline(text: str, max_len: int = MAX_CONSOLE_ERROR_LINE_LEN) -> str:
    return sanitize_single_line(text, max_len).replace("`", "'")


def _safe_code_fence(content: str) -> str:
    longest = max((len(match.group(0)) for match in BACKTICK_RUN_RE.finditer(content)), default=0)
    return "`" * max(3, longest + 1)


def _format_source_hint(hint: DesignSourceHint | None) -> str:
    if hint is None:
        return "Unavailable"
    location = _sanitize_md_inline(hint.file_name, MAX_FILE_NAME_LEN)
    if hint.line_number is not None:
        location = f"{location}:{hint.line_number}"
        if hint.column_number is not None:
            location = f"{location}:{hint.column_number}"
    if hint.component_name:
        comp = _sanitize_md_inline(hint.component_name, MAX_COMPONENT_NAME_LEN)
        return f"`{comp}` ({location})"
    return f"`{location}`"


def _append_cdp_sections(lines: list[str], capture: CdpCaptureOutcome | None) -> None:
    if capture is None:
        return
    if capture.screenshot_rel_path:
        lines.extend(
            [
                "",
                "## Visual Screenshot (CDP)",
                "",
                f"- **Screenshot**: `{capture.screenshot_rel_path}`",
            ]
        )
    if capture.console_errors or capture.network_errors:
        lines.extend(["", "## CDP Console & Network Logs", ""])
        for entry in capture.console_errors:
            if cleaned := _sanitize_md_inline(entry):
                lines.append(f"- [console] `{cleaned}`")
        for entry in capture.network_errors:
            if cleaned := _sanitize_md_inline(entry):
                lines.append(f"- [network] `{cleaned}`")


def _render_design_note_markdown(
    note_id: str, req: CreateDesignNoteRequest, capture: CdpCaptureOutcome | None = None
) -> str:
    rect = req.bounding_rect
    page_url = _sanitize_md_inline(req.page_url, MAX_URL_LEN)
    selector = _sanitize_md_inline(req.selector, MAX_URL_LEN)
    lines = [
        f"# Design Note `{note_id}`",
        "",
        f"- **Created At**: {datetime.now(UTC).isoformat()}",
        f"- **Page URL**: `{page_url}`",
        f"- **Viewport**: {req.viewport.width} x {req.viewport.height}",
        f"- **Selector**: `{selector}`",
        f"- **Source Hint**: {_format_source_hint(req.source_hint)}",
        (
            f"- **Bounding Rect**: x={rect.x:.2f}, y={rect.y:.2f}, "
            f"w={rect.width:.2f}, h={rect.height:.2f}"
        ),
        "",
        "## Requested Change",
        "",
        req.user_note.strip(),
    ]
    if summary := _sanitize_md_inline(req.text_summary, MAX_TEXT_SUMMARY_LEN):
        lines.extend(["", "## Text Summary", "", summary])
    if req.computed_styles:
        lines.extend(["", "## Computed Styles", ""])
        for key, value in sorted(req.computed_styles.items()):
            safe_k = _sanitize_md_inline(key, MAX_STYLE_KEY_LEN)
            safe_v = _sanitize_md_inline(value, MAX_STYLE_VALUE_LEN)
            if safe_k:
                lines.append(f"- `{safe_k}`: `{safe_v}`")
    if outer_html := req.outer_html.strip():
        fence = _safe_code_fence(outer_html)
        lines.extend(["", "## Outer HTML", "", f"{fence}html", outer_html, fence])
    if req.console_errors:
        lines.extend(["", "## Recent Console Errors", ""])
        for entry in req.console_errors:
            if cleaned := _sanitize_md_inline(entry):
                lines.append(f"- `{cleaned}`")
    _append_cdp_sections(lines, capture)
    return "\n".join(lines) + "\n"


def _is_link_or_junction(path: Path) -> bool:
    is_junction = getattr(os.path, "isjunction", None)
    return path.is_symlink() or (callable(is_junction) and bool(is_junction(path)))


def _ensure_safe_notes_dir_sync(repo_root: Path) -> Path:
    root_resolved = repo_root.resolve()
    harness_dir = root_resolved / ".harness"
    if _is_link_or_junction(harness_dir):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Refusing to write through symlinked .harness", HTTP_FORBIDDEN
        )
    harness_dir.mkdir(exist_ok=True)
    if not harness_dir.resolve().is_relative_to(root_resolved):
        raise HarnessError(ErrorCode.FORBIDDEN, ".harness escapes workspace root", HTTP_FORBIDDEN)
    notes_dir = harness_dir / "design-notes"
    if _is_link_or_junction(notes_dir):
        raise HarnessError(
            ErrorCode.FORBIDDEN,
            "Refusing to write through symlinked .harness/design-notes",
            HTTP_FORBIDDEN,
        )
    notes_dir.mkdir(exist_ok=True)
    if not notes_dir.resolve().is_relative_to(root_resolved):
        raise HarnessError(
            ErrorCode.FORBIDDEN, ".harness/design-notes escapes workspace root", HTTP_FORBIDDEN
        )
    return notes_dir


def _write_note_file_sync(repo_root: Path, note_id: str, content: str) -> None:
    notes_dir = _ensure_safe_notes_dir_sync(repo_root)
    target = notes_dir / f"{note_id}.md"
    tmp_path = notes_dir / f".{note_id}-{uuid4().hex[:8]}.tmp"
    encoded = content.encode("utf-8")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | int(getattr(os, "O_BINARY", 0))
    created = False
    try:
        fd = os.open(tmp_path, flags, TEMP_FILE_MODE)
        created = True
        try:
            view = memoryview(encoded)
            written = 0
            while written < len(encoded):
                written += os.write(fd, view[written:])
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp_path, target)
        created = False
    except OSError as exc:
        raise HarnessError(
            ErrorCode.INTERNAL_ERROR, f"Failed to write design note: {exc}", HTTP_INTERNAL_ERROR
        ) from exc
    finally:
        if created:
            with suppress(OSError):
                os.unlink(tmp_path)


def _build_prompts(
    rel_path: str, req: CreateDesignNoteRequest, capture: CdpCaptureOutcome | None = None
) -> tuple[str, str, str]:
    selector_clean = sanitize_single_line(req.selector, MAX_TERMINAL_SELECTOR_LEN)
    note_clean = sanitize_single_line(req.user_note, MAX_TERMINAL_NOTE_LEN)
    screenshot_rel = capture.screenshot_rel_path if capture else None
    shot_ref = f" (screenshot: {screenshot_rel})" if screenshot_rel else ""
    terminal_prompt = sanitize_single_line(
        f"Inspect {rel_path}{shot_ref} and update UI element '{selector_clean}': {note_clean}",
        MAX_TERMINAL_SELECTOR_LEN + MAX_TERMINAL_NOTE_LEN + 160,
    )
    task_title = sanitize_single_line(f"UI: {note_clean}", MAX_TASK_TITLE_LEN)
    source_line = (
        f"\nSource hint: {_format_source_hint(req.source_hint)}" if req.source_hint else ""
    )
    shot_line = f"\nScreenshot: `{screenshot_rel}`" if screenshot_rel else ""
    page_url_clean = _sanitize_md_inline(req.page_url, MAX_URL_LEN)
    selector_md = _sanitize_md_inline(req.selector, MAX_URL_LEN)
    task_prompt = (
        f"Read `{rel_path}` for full DOM, computed styles, and console context.\n"
        f"Page: {page_url_clean}\n"
        f"Selector: `{selector_md}`{source_line}{shot_line}\n\n"
        f"Requested change:\n{req.user_note.strip()}"
    )
    return terminal_prompt, task_title, task_prompt


async def write_design_note(
    repo_root: Path, req: CreateDesignNoteRequest, capture: CdpCaptureOutcome | None = None
) -> DesignNoteResponse:
    await ensure_harness_excluded(repo_root)
    note_id = f"dn-{uuid4().hex[:12]}"
    rel_path = f".harness/design-notes/{note_id}.md"
    markdown = _render_design_note_markdown(note_id, req, capture)
    await asyncio.to_thread(_write_note_file_sync, repo_root, note_id, markdown)
    terminal_prompt, task_title, task_prompt = _build_prompts(rel_path, req, capture)
    return DesignNoteResponse(
        note_id=note_id,
        rel_path=rel_path,
        terminal_prompt=terminal_prompt,
        task_title=task_title,
        task_prompt=task_prompt,
        screenshot_rel_path=capture.screenshot_rel_path if capture else None,
        cdp_console_errors=capture.console_errors if capture else (),
        cdp_network_errors=capture.network_errors if capture else (),
        capture_status=capture.status if capture else "skipped",
        capture_warning=capture.warning if capture else None,
    )
