"""工作区与隔离区只读文件树枚举及受控内容预览（含防越界、密钥脱敏与乐观锁元信息）。"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
from pathlib import Path

from core.env_manifest import is_grafted_path_sync
from core.fs_browser import (
    assert_safe_preview_segments,
    decode_utf8_chunk,
    has_sensitive_segment,
    infer_language,
    map_preview_fs_error,
)
from core.fs_browser import has_symlink_component as has_symlink_component
from core.fs_browser import is_sensitive_filename as is_sensitive_filename
from core.fs_browser import normalize_rel_path as normalize_rel_path
from core.git_ops import run_git
from core.worktree_ownership import verify_active_worktree_dir
from models.errors import HTTP_FORBIDDEN, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.files import (
    WorkspaceFileEntry,
    WorkspaceFilePreviewResponse,
    WorkspaceFilesResponse,
)
from models.schemas import SAFE_ID_PATTERN

MAX_PREVIEW_BYTES = 512 * 1024
MAX_PREVIEW_LINES = 5000
MAX_DIR_ENTRIES = 2000
SAFE_WT_RE = re.compile(SAFE_ID_PATTERN)
IGNORED_NAMES = frozenset(
    {".git", "node_modules", ".harness", ".lockbay", "__pycache__", ".venv", "dist", "target"}
)


def resolve_target_sync(base_root: Path, rel_path: str) -> tuple[Path, str]:
    root_resolved = base_root.resolve()
    normalized = normalize_rel_path(rel_path)
    assert_safe_preview_segments(normalized.split("/"))
    candidate = root_resolved / normalized if normalized else root_resolved
    try:
        resolved = candidate.resolve()
    except (OSError, RuntimeError) as exc:
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Invalid path: {normalized}", HTTP_NOT_FOUND
        ) from exc
    if not resolved.is_relative_to(root_resolved):
        raise HarnessError(ErrorCode.FORBIDDEN, "Path escapes workspace root", HTTP_FORBIDDEN)
    assert_safe_preview_segments(resolved.relative_to(root_resolved).parts)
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


async def resolve_base_root(repo_root: Path, worktree_id: str | None) -> tuple[Path, str]:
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
        resolved_parts = resolved.relative_to(root_resolved).parts
        is_link = entry.is_symlink() or os.path.isjunction(entry.path)
        if is_link:
            assert_safe_preview_segments(resolved_parts)
        is_dir = resolved.is_dir()
        if is_link and is_dir and has_sensitive_segment(resolved_parts):
            return None
        size = 0 if is_dir else resolved.stat().st_size
    except (OSError, ValueError, RuntimeError, HarnessError):
        return None
    item_rel = f"{normalized}/{entry.name}" if normalized else entry.name
    sensitive = (not is_dir) and (
        has_sensitive_segment(item_rel.split("/")) or has_sensitive_segment(resolved_parts)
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
    target, normalized = resolve_target_sync(root_resolved, rel_path)
    try:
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
                    if len(entries) >= MAX_DIR_ENTRIES:
                        break
    except OSError as exc:
        raise map_preview_fs_error(exc, normalized) from exc
    entries.sort(key=lambda item: (item.is_ignored, not item.is_dir, item.name.lower()))
    return WorkspaceFilesResponse(
        root_label=root_label,
        worktree_id=worktree_id,
        current_rel_path=normalized,
        entries=tuple(entries),
    )


def _meta_preview(
    mode: str, rel: str, wt: str | None, st: os.stat_result, lang: str
) -> WorkspaceFilePreviewResponse:
    return WorkspaceFilePreviewResponse(
        rel_path=rel,
        worktree_id=wt,
        size=st.st_size,
        line_count=0,
        redacted=mode == "redacted",
        is_binary=mode == "binary",
        language_hint=lang,
        content=None,
        etag=None,
        mtime_ns=st.st_mtime_ns,
        editable=False,
        readonly_reason="sensitive" if mode == "redacted" else "binary",
    )


def _read_target_bytes_sync(
    root_resolved: Path, target: Path, normalized: str
) -> tuple[os.stat_result, bytes | None]:
    try:
        if not normalized or not target.exists():
            raise HarnessError(ErrorCode.NOT_FOUND, f"File not found: {normalized}", HTTP_NOT_FOUND)
        if not target.is_file():
            raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Not a regular file: {normalized}")
        st = target.stat()
        resolved_parts = target.relative_to(root_resolved).parts
        if has_sensitive_segment(normalized.split("/")) or has_sensitive_segment(resolved_parts):
            return st, None
        with target.open("rb") as fh:
            return st, fh.read(MAX_PREVIEW_BYTES + 1)
    except OSError as exc:
        raise map_preview_fs_error(exc, normalized) from exc


def _read_editability(
    root_resolved: Path, repo_root: Path, worktree_id: str | None, normalized: str
) -> tuple[bool, str | None]:
    if has_symlink_component(root_resolved, normalized):
        return False, "symlink"
    if is_grafted_path_sync(repo_root, worktree_id, normalized):
        return False, "protected"
    return True, None


def _read_file_sync(
    base_root: Path, rel_path: str, worktree_id: str | None, repo_root: Path
) -> WorkspaceFilePreviewResponse:
    root_resolved = base_root.resolve()
    target, normalized = resolve_target_sync(root_resolved, rel_path)
    st, raw = _read_target_bytes_sync(root_resolved, target, normalized)
    lang = infer_language(target.name)
    if raw is None:
        return _meta_preview("redacted", normalized, worktree_id, st, lang)
    cut_bytes, chunk = len(raw) > MAX_PREVIEW_BYTES, raw[:MAX_PREVIEW_BYTES]
    text = None if b"\x00" in chunk else decode_utf8_chunk(chunk, cut_bytes)
    if text is None:
        return _meta_preview("binary", normalized, worktree_id, st, lang)
    lines = text.splitlines()
    cut_lines = len(lines) > MAX_PREVIEW_LINES
    truncated = cut_bytes or cut_lines
    content = "\n".join(lines[:MAX_PREVIEW_LINES]) if cut_lines else text
    line_count = MAX_PREVIEW_LINES if cut_lines else len(lines)
    if truncated:
        editable, reason, etag = False, "truncated", None
    else:
        editable, reason = _read_editability(root_resolved, repo_root, worktree_id, normalized)
        etag = hashlib.sha256(chunk).hexdigest()
    return WorkspaceFilePreviewResponse(
        rel_path=normalized,
        worktree_id=worktree_id,
        size=st.st_size,
        line_count=line_count,
        truncated=truncated,
        language_hint=lang,
        content=content,
        etag=etag,
        mtime_ns=st.st_mtime_ns,
        editable=editable,
        readonly_reason=reason,
    )


async def list_workspace_files(
    repo_root: Path, rel_path: str = "", worktree_id: str | None = None
) -> WorkspaceFilesResponse:
    base_root, root_label = await resolve_base_root(repo_root, worktree_id)
    return await asyncio.to_thread(_list_dir_sync, base_root, rel_path, worktree_id, root_label)


async def read_workspace_file(
    repo_root: Path, rel_path: str, worktree_id: str | None = None
) -> WorkspaceFilePreviewResponse:
    base_root, _ = await resolve_base_root(repo_root, worktree_id)
    return await asyncio.to_thread(_read_file_sync, base_root, rel_path, worktree_id, repo_root)
