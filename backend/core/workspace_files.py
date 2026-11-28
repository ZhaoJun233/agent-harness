"""工作区与隔离区只读文件树枚举及受控内容预览（含防越界与密钥脱敏）。"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path, PurePosixPath
from types import MappingProxyType

from core.git_ops import run_git
from core.worktree_ownership import verify_active_worktree_dir
from models.errors import HTTP_FORBIDDEN, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import (
    WorkspaceFileEntry,
    WorkspaceFilePreviewResponse,
    WorkspaceFilesResponse,
)
from models.schemas import SAFE_ID_PATTERN

MAX_PREVIEW_BYTES = 256 * 1024
MAX_PREVIEW_LINES = 2000
SAFE_WT_RE = re.compile(SAFE_ID_PATTERN)
WINDOWS_DRIVE_RE = re.compile(r"^[a-zA-Z]:")
IGNORED_NAMES = frozenset(
    {".git", "node_modules", ".harness", "__pycache__", ".venv", "dist", "target"}
)
SENSITIVE_EXACT = frozenset({".env", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"})
SENSITIVE_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".keystore")
LANG_MAP = MappingProxyType(
    {
        ".py": "python",
        ".ts": "typescript",
        ".tsx": "tsx",
        ".js": "javascript",
        ".jsx": "jsx",
        ".json": "json",
        ".md": "markdown",
        ".markdown": "markdown",
        ".css": "css",
        ".html": "html",
        ".rs": "rust",
        ".toml": "toml",
        ".yaml": "yaml",
        ".yml": "yaml",
        ".sh": "shell",
        ".ps1": "powershell",
    }
)


def is_sensitive_filename(name: str) -> bool:
    lower = name.lower()
    if lower in SENSITIVE_EXACT or lower.startswith(".env."):
        return True
    if lower.startswith(("id_rsa.", "id_ed25519.", "id_ecdsa.", "id_dsa.")):
        return True
    return lower.endswith(SENSITIVE_SUFFIXES)


def _infer_language(name: str) -> str:
    return LANG_MAP.get(Path(name).suffix.lower(), "plaintext")


def _normalize_rel_path(raw: str) -> str:
    cleaned = raw.strip().replace("\\", "/")
    if "\x00" in cleaned:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "Invalid null byte in path")
    if not cleaned or cleaned == ".":
        return ""
    if cleaned.startswith("/") or WINDOWS_DRIVE_RE.match(cleaned):
        raise HarnessError(ErrorCode.FORBIDDEN, "Absolute paths are not allowed", HTTP_FORBIDDEN)
    posix = PurePosixPath(cleaned)
    if ".." in posix.parts:
        raise HarnessError(ErrorCode.FORBIDDEN, "Path traversal is not allowed", HTTP_FORBIDDEN)
    parts = [p for p in posix.parts if p not in ("", ".")]
    return "/".join(parts)


def _resolve_target_sync(base_root: Path, rel_path: str) -> tuple[Path, str]:
    root_resolved = base_root.resolve()
    normalized = _normalize_rel_path(rel_path)
    candidate = root_resolved / normalized if normalized else root_resolved
    try:
        resolved = candidate.resolve()
    except (OSError, RuntimeError) as exc:
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Invalid path: {normalized}", HTTP_NOT_FOUND
        ) from exc
    if not resolved.is_relative_to(root_resolved):
        raise HarnessError(ErrorCode.FORBIDDEN, "Path escapes workspace root", HTTP_FORBIDDEN)
    return resolved, normalized


def _worktree_candidate_sync(repo_root: Path, worktree_id: str) -> tuple[Path, Path]:
    if not SAFE_WT_RE.fullmatch(worktree_id):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid worktree_id: '{worktree_id}'")
    repo_base = repo_root.resolve()
    wt_path = repo_base / ".harness" / "worktrees" / worktree_id
    if not os.path.lexists(wt_path):
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Worktree not found: {worktree_id}", HTTP_NOT_FOUND
        )
    return repo_base, wt_path


async def _resolve_base_root(repo_root: Path, worktree_id: str | None) -> tuple[Path, str]:
    if worktree_id is None:
        resolved = await asyncio.to_thread(repo_root.resolve)
        return resolved, resolved.name or str(resolved)
    repo_base, wt_path = await asyncio.to_thread(_worktree_candidate_sync, repo_root, worktree_id)
    await verify_active_worktree_dir(repo_base, worktree_id, wt_path, run_git)
    return wt_path, f"harness/{worktree_id}"


def _build_dir_entry(
    entry: os.DirEntry[str], root_resolved: Path, normalized: str
) -> WorkspaceFileEntry | None:
    try:
        resolved = Path(entry.path).resolve()
        if not resolved.is_relative_to(root_resolved):
            return None
        is_dir = resolved.is_dir()
        size = 0 if is_dir else resolved.stat().st_size
    except (OSError, ValueError, RuntimeError):
        return None
    item_rel = f"{normalized}/{entry.name}" if normalized else entry.name
    sensitive = (not is_dir) and (
        is_sensitive_filename(entry.name) or is_sensitive_filename(resolved.name)
    )
    return WorkspaceFileEntry(
        name=entry.name,
        rel_path=item_rel,
        is_dir=is_dir,
        size=size,
        is_sensitive=sensitive,
        is_ignored=entry.name in IGNORED_NAMES,
    )


def _list_dir_sync(
    base_root: Path, rel_path: str, worktree_id: str | None, root_label: str
) -> WorkspaceFilesResponse:
    root_resolved = base_root.resolve()
    target, normalized = _resolve_target_sync(root_resolved, rel_path)
    if not target.exists():
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Directory not found: {normalized}", HTTP_NOT_FOUND
        )
    if not target.is_dir():
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Not a directory: {normalized}")

    entries: list[WorkspaceFileEntry] = []
    with os.scandir(target) as it:
        for entry in it:
            item = _build_dir_entry(entry, root_resolved, normalized)
            if item is not None:
                entries.append(item)
    entries.sort(key=lambda item: (item.is_ignored, not item.is_dir, item.name.lower()))
    return WorkspaceFilesResponse(
        root_label=root_label,
        worktree_id=worktree_id,
        current_rel_path=normalized,
        entries=tuple(entries),
    )


def _decode_utf8_chunk(chunk: bytes, cut_bytes: bool) -> str | None:
    if not cut_bytes:
        try:
            return chunk.decode("utf-8")
        except UnicodeDecodeError:
            return None
    for trim in range(4):
        view = chunk[: len(chunk) - trim] if trim else chunk
        try:
            return view.decode("utf-8")
        except UnicodeDecodeError:
            continue
    return None


def _meta_preview(
    mode: str, rel: str, wt: str | None, size: int, lang: str
) -> WorkspaceFilePreviewResponse:
    return WorkspaceFilePreviewResponse(
        rel_path=rel,
        worktree_id=wt,
        size=size,
        line_count=0,
        redacted=mode == "redacted",
        is_binary=mode == "binary",
        language_hint=lang,
        content=None,
    )


def _read_file_sync(
    base_root: Path, rel_path: str, worktree_id: str | None
) -> WorkspaceFilePreviewResponse:
    target, normalized = _resolve_target_sync(base_root, rel_path)
    if not normalized or not target.exists():
        raise HarnessError(ErrorCode.NOT_FOUND, f"File not found: {normalized}", HTTP_NOT_FOUND)
    if not target.is_file():
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Not a regular file: {normalized}")

    stat_size = target.stat().st_size
    lang = _infer_language(target.name)
    req_name = PurePosixPath(normalized).name
    if is_sensitive_filename(target.name) or is_sensitive_filename(req_name):
        return _meta_preview("redacted", normalized, worktree_id, stat_size, lang)

    with target.open("rb") as fh:
        raw = fh.read(MAX_PREVIEW_BYTES + 1)
    cut_bytes = len(raw) > MAX_PREVIEW_BYTES
    chunk = raw[:MAX_PREVIEW_BYTES]
    text = None if b"\x00" in chunk else _decode_utf8_chunk(chunk, cut_bytes)
    if text is None:
        return _meta_preview("binary", normalized, worktree_id, stat_size, lang)

    lines = text.splitlines()
    cut_lines = len(lines) > MAX_PREVIEW_LINES
    if cut_lines:
        lines = lines[:MAX_PREVIEW_LINES]
    return WorkspaceFilePreviewResponse(
        rel_path=normalized,
        worktree_id=worktree_id,
        size=stat_size,
        line_count=len(lines),
        truncated=cut_bytes or cut_lines,
        language_hint=lang,
        content="\n".join(lines),
    )


async def list_workspace_files(
    repo_root: Path, rel_path: str = "", worktree_id: str | None = None
) -> WorkspaceFilesResponse:
    base_root, root_label = await _resolve_base_root(repo_root, worktree_id)
    return await asyncio.to_thread(_list_dir_sync, base_root, rel_path, worktree_id, root_label)


async def read_workspace_file(
    repo_root: Path, rel_path: str, worktree_id: str | None = None
) -> WorkspaceFilePreviewResponse:
    base_root, _ = await _resolve_base_root(repo_root, worktree_id)
    return await asyncio.to_thread(_read_file_sync, base_root, rel_path, worktree_id)
