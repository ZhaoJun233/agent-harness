"""Design Mode 批注原子落盘与单行终端指令净化。"""

from __future__ import annotations

import asyncio
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

from core.design_artifacts import artifact_directory
from core.design_terminal_prompt import sanitize_single_line, terminal_reference
from core.git_ops import ensure_harness_excluded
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

BACKTICK_RUN_RE = re.compile(r"`+")
MAX_TASK_TITLE_LEN = 120
MAX_CONSOLE_ERROR_LINE_LEN = 400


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


def _write_note_file_sync(
    root: Path, name: str, content: str, capture: CdpCaptureOutcome | None
) -> None:
    with artifact_directory(root, "design-notes") as notes:
        if capture is None or capture.png is None or capture.screenshot_rel_path is None:
            notes.publish(name, content.encode())
            return
        screenshot = Path(capture.screenshot_rel_path).name
        with artifact_directory(root, "design-captures") as captures:
            captures.publish(screenshot, capture.png)
            try:
                notes.publish(name, content.encode())
            except BaseException:
                captures.discard(screenshot)
                raise


def _task_prompt(rel_path: str, req: CreateDesignNoteRequest, screenshot_rel: str | None) -> str:
    source_line = (
        f"\nSource hint: {_format_source_hint(req.source_hint)}" if req.source_hint else ""
    )
    shot_line = f"\nScreenshot: `{screenshot_rel}`" if screenshot_rel else ""
    page_url_clean = _sanitize_md_inline(req.page_url, MAX_URL_LEN)
    selector_md = _sanitize_md_inline(req.selector, MAX_URL_LEN)
    return (
        f"Read `{rel_path}` for full DOM, computed styles, and console context.\n"
        f"Page: {page_url_clean}\n"
        f"Selector: `{selector_md}`{source_line}{shot_line}\n\n"
        f"Requested change:\n{req.user_note.strip()}"
    )


async def write_design_note(
    repo_root: Path, req: CreateDesignNoteRequest, capture: CdpCaptureOutcome | None = None
) -> DesignNoteResponse:
    await ensure_harness_excluded(repo_root)
    note_id = f"dn-{uuid4().hex[:12]}"
    rel_path = f".harness/design-notes/{note_id}.md"
    markdown = _render_design_note_markdown(note_id, req, capture)
    await asyncio.to_thread(_write_note_file_sync, repo_root, f"{note_id}.md", markdown, capture)
    screenshot = capture.screenshot_rel_path if capture else None
    root = repo_root if repo_root.is_absolute() else await asyncio.to_thread(repo_root.absolute)
    return DesignNoteResponse(
        note_id=note_id,
        rel_path=rel_path,
        terminal_prompt=terminal_reference(root, rel_path, screenshot, req),
        task_title=sanitize_single_line(f"UI: {req.user_note.strip()}", MAX_TASK_TITLE_LEN),
        task_prompt=_task_prompt(rel_path, req, screenshot),
        screenshot_rel_path=screenshot,
        cdp_console_errors=capture.console_errors if capture else (),
        cdp_network_errors=capture.network_errors if capture else (),
        capture_status=capture.status if capture else "skipped",
        capture_warning=capture.warning if capture else None,
    )
