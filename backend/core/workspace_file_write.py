"""工作区与隔离区受控原子写入（五重安全护栏与 SHA-256 乐观锁）。"""

from __future__ import annotations

import asyncio
import hashlib
import os
import stat
from contextlib import suppress
from pathlib import Path, PurePosixPath
from uuid import uuid4

from core.env_manifest import is_grafted_path_sync
from core.fs_browser import (
    assert_safe_preview_segments,
    is_sensitive_filename,
    map_preview_fs_error,
)
from core.workspace_files import (
    has_symlink_component,
    normalize_rel_path,
    resolve_base_root,
)
from models.errors import (
    HTTP_CONFLICT,
    HTTP_FORBIDDEN,
    HTTP_NOT_FOUND,
    ErrorCode,
    HarnessError,
)
from models.files import WriteWorkspaceFileRequest, WriteWorkspaceFileResponse

MAX_WRITE_BYTES = 1_048_576
TEMP_FILE_MODE = 0o600


def _validate_payload(content: str) -> bytes:
    if "\x00" in content:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "Binary NUL byte is not allowed in content")
    try:
        encoded = content.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "Invalid UTF-8 content") from exc
    if len(encoded) > MAX_WRITE_BYTES:
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR,
            f"Payload exceeds maximum write size of {MAX_WRITE_BYTES} bytes",
        )
    return encoded


def _is_binary_bytes(raw: bytes) -> bool:
    if b"\x00" in raw:
        return True
    try:
        raw.decode("utf-8")
    except UnicodeDecodeError:
        return True
    return False


def _resolve_writable_target_sync(
    root_resolved: Path, repo_root: Path, worktree_id: str | None, normalized: str
) -> Path:
    req_name = PurePosixPath(normalized).name
    if is_sensitive_filename(req_name):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Writing to sensitive files is forbidden", HTTP_FORBIDDEN
        )
    if is_grafted_path_sync(repo_root, worktree_id, normalized):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Writing to grafted worktree files is forbidden", HTTP_FORBIDDEN
        )
    if has_symlink_component(root_resolved, normalized):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Writing through symlinks is forbidden", HTTP_FORBIDDEN
        )
    candidate = root_resolved / normalized
    if not os.path.lexists(candidate):
        raise HarnessError(ErrorCode.NOT_FOUND, f"File not found: {normalized}", HTTP_NOT_FOUND)
    return _verify_resolved_file_sync(root_resolved, candidate, normalized)


def _verify_resolved_file_sync(root_resolved: Path, candidate: Path, normalized: str) -> Path:
    try:
        resolved_parent = candidate.parent.resolve()
        resolved_target = candidate.resolve()
    except (OSError, RuntimeError) as exc:
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Invalid path: {normalized}", HTTP_NOT_FOUND
        ) from exc
    if not resolved_parent.is_relative_to(root_resolved) or not resolved_target.is_relative_to(
        root_resolved
    ):
        raise HarnessError(ErrorCode.FORBIDDEN, "Path escapes workspace root", HTTP_FORBIDDEN)
    assert_safe_preview_segments(resolved_target.relative_to(root_resolved).parts)
    if is_sensitive_filename(resolved_target.name):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Writing to sensitive files is forbidden", HTTP_FORBIDDEN
        )
    if not resolved_target.is_file():
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Not a regular file: {normalized}")
    return resolved_target


def _read_bounded_target_sync(target: Path, normalized: str) -> tuple[bytes, int]:
    try:
        st = target.stat()
        if not stat.S_ISREG(st.st_mode):
            raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Not a regular file: {normalized}")
        st_mode = stat.S_IMODE(st.st_mode)
        if not (st_mode & stat.S_IWUSR):
            raise HarnessError(ErrorCode.FORBIDDEN, "File is read-only", HTTP_FORBIDDEN)
        if st.st_size > MAX_WRITE_BYTES:
            raise HarnessError(
                ErrorCode.VALIDATION_ERROR,
                f"File exceeds maximum editable size of {MAX_WRITE_BYTES} bytes",
            )
        with target.open("rb") as fh:
            current_bytes = fh.read(MAX_WRITE_BYTES + 1)
    except OSError as exc:
        raise map_preview_fs_error(exc, normalized) from exc
    if len(current_bytes) > MAX_WRITE_BYTES:
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR,
            f"File exceeds maximum editable size of {MAX_WRITE_BYTES} bytes",
        )
    return current_bytes, st_mode


def _atomic_write_sync(
    target: Path, encoded: bytes, st_mode: int, normalized: str
) -> os.stat_result:
    tmp_path = target.parent / f".harness-edit-{uuid4().hex}.tmp"
    # O_BINARY prevents Windows CRT from translating '\n' into '\r\n' during os.write.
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
        with suppress(OSError):
            os.chmod(tmp_path, st_mode)
        os.replace(tmp_path, target)
        created = False
        return target.stat()
    except OSError as exc:
        raise map_preview_fs_error(exc, normalized) from exc
    finally:
        if created:
            with suppress(OSError):
                os.chmod(tmp_path, stat.S_IWRITE | stat.S_IREAD)
            with suppress(OSError):
                os.unlink(tmp_path)


def _write_file_sync(
    base_root: Path, repo_root: Path, req: WriteWorkspaceFileRequest, normalized: str
) -> WriteWorkspaceFileResponse:
    root_resolved = base_root.resolve()
    target = _resolve_writable_target_sync(root_resolved, repo_root, req.worktree_id, normalized)
    encoded = _validate_payload(req.content)
    if not req.force_overwrite and not (req.expected_etag and req.expected_etag.strip()):
        raise HarnessError(
            ErrorCode.CONFLICT,
            "File was modified on disk; reload or force overwrite",
            HTTP_CONFLICT,
        )
    current_bytes, st_mode = _read_bounded_target_sync(target, normalized)
    if _is_binary_bytes(current_bytes):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Cannot write to binary file: {normalized}")
    current_etag = hashlib.sha256(current_bytes).hexdigest()
    if not req.force_overwrite and req.expected_etag != current_etag:
        raise HarnessError(
            ErrorCode.CONFLICT,
            "File was modified on disk; reload or force overwrite",
            HTTP_CONFLICT,
        )
    new_stat = _atomic_write_sync(target, encoded, st_mode, normalized)
    return WriteWorkspaceFileResponse(
        rel_path=normalized,
        worktree_id=req.worktree_id,
        size=len(encoded),
        line_count=len(req.content.splitlines()),
        etag=hashlib.sha256(encoded).hexdigest(),
        mtime_ns=new_stat.st_mtime_ns,
    )


async def write_workspace_file(
    repo_root: Path, req: WriteWorkspaceFileRequest
) -> WriteWorkspaceFileResponse:
    normalized = normalize_rel_path(req.path)
    if not normalized:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "File path must not be empty")
    assert_safe_preview_segments(normalized.split("/"))
    base_root, _ = await resolve_base_root(repo_root, req.worktree_id)
    return await asyncio.to_thread(_write_file_sync, base_root, repo_root, req, normalized)
