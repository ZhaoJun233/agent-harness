import json
import re
from pathlib import Path

from models.preview import CreateDesignNoteRequest

ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
WHITESPACE_RE = re.compile(r"\s+")
MAX_TERMINAL_SELECTOR_LEN = 96
MAX_TERMINAL_NOTE_LEN = 200


def sanitize_single_line(text: str, max_len: int) -> str:
    stripped = ANSI_ESCAPE_RE.sub(" ", text)
    cleaned = CONTROL_CHARS_RE.sub(" ", stripped)
    collapsed = WHITESPACE_RE.sub(" ", cleaned).strip()
    if len(collapsed) <= max_len:
        return collapsed
    return collapsed[: max_len - 3].rstrip() + "..."


def _terminal_path(path: Path) -> str:
    text = path.as_posix()
    return (
        text
        if re.fullmatch(r"[\w./:-]+", text)
        else json.dumps(text, ensure_ascii=not text.isprintable())
    )


def terminal_reference(
    repo: Path, note: str, shot: str | None, req: CreateDesignNoteRequest
) -> str:
    shot_ref = f" (screenshot: {_terminal_path(repo / shot)})" if shot else ""
    selector = sanitize_single_line(req.selector, MAX_TERMINAL_SELECTOR_LEN)
    change = sanitize_single_line(req.user_note, MAX_TERMINAL_NOTE_LEN)
    ref = _terminal_path(repo / note)
    return f"Inspect {ref}{shot_ref} and update UI element '{selector}': {change}"
