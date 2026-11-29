"""工作区与隔离区受控原子写入（五重安全护栏与 SHA-256 乐观锁）。"""

from __future__ import annotations

import asyncio
import errno
import hashlib
import os
import stat
import threading
from contextlib import nullcontext, suppress
from pathlib import Path
from uuid import uuid4

from core.env_manifest import is_grafted_path_sync
from core.fs_browser import (
    assert_safe_preview_segments,
    has_sensitive_segment,
    map_preview_fs_error,
)
from core.workspace_files import has_symlink_component, normalize_rel_path, resolve_base_root
from models.errors import HTTP_CONFLICT, HTTP_FORBIDDEN, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.files import WriteWorkspaceFileRequest, WriteWorkspaceFileResponse

MAX_WRITE_BYTES = 1_048_576
TEMP_FILE_MODE = 0o600
WIN_TRANSIENT_LOCK_ERRNOS = frozenset({5, 32, 33})
WIN_REPLACE_DELAYS_SEC = (0.02, 0.03, 0.05, 0.06, 0.08)
WIN_UNLINK_DELAYS_SEC = (0.01, 0.02, 0.04)
ETAG_CONFLICT_MSG = "File was modified on disk; reload or force overwrite"
SYMLINK_FORBIDDEN_MSG = "Writing through symlinks is forbidden"
SENSITIVE_FORBIDDEN_MSG = "Writing to sensitive files is forbidden"
SIZE_LIMIT_MSG = f"File exceeds maximum editable size of {MAX_WRITE_BYTES} bytes"


def _validate_payload(content: str) -> bytes:
    if "\x00" in content:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "Binary NUL byte is not allowed in content")
    try:
        encoded = content.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "Invalid UTF-8 content") from exc
    if len(encoded) > MAX_WRITE_BYTES:
        msg = f"Payload exceeds maximum write size of {MAX_WRITE_BYTES} bytes"
        raise HarnessError(ErrorCode.VALIDATION_ERROR, msg)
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
    if has_sensitive_segment(normalized.split("/")):
        raise HarnessError(ErrorCode.FORBIDDEN, SENSITIVE_FORBIDDEN_MSG, HTTP_FORBIDDEN)
    if is_grafted_path_sync(repo_root, worktree_id, normalized):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Writing to grafted worktree files is forbidden", HTTP_FORBIDDEN
        )
    if has_symlink_component(root_resolved, normalized):
        raise HarnessError(ErrorCode.FORBIDDEN, SYMLINK_FORBIDDEN_MSG, HTTP_FORBIDDEN)
    candidate = root_resolved / normalized
    if not os.path.lexists(candidate):
        raise HarnessError(ErrorCode.NOT_FOUND, f"File not found: {normalized}", HTTP_NOT_FOUND)
    return _verify_resolved_file_sync(root_resolved, candidate, normalized)


def _verify_resolved_file_sync(root_resolved: Path, candidate: Path, normalized: str) -> Path:
    try:
        resolved_parent = candidate.parent.resolve()
        resolved_target = candidate.resolve()
    except (OSError, RuntimeError) as exc:
        msg = f"Invalid path: {normalized}"
        raise HarnessError(ErrorCode.NOT_FOUND, msg, HTTP_NOT_FOUND) from exc
    if not (
        resolved_parent.is_relative_to(root_resolved)
        and resolved_target.is_relative_to(root_resolved)
    ):
        raise HarnessError(ErrorCode.FORBIDDEN, "Path escapes workspace root", HTTP_FORBIDDEN)
    resolved_parts = resolved_target.relative_to(root_resolved).parts
    assert_safe_preview_segments(resolved_parts)
    if has_sensitive_segment(resolved_parts):
        raise HarnessError(ErrorCode.FORBIDDEN, SENSITIVE_FORBIDDEN_MSG, HTTP_FORBIDDEN)
    if not resolved_target.is_file():
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Not a regular file: {normalized}")
    return resolved_target


def _open_nofollow_read_sync(target: Path) -> int:
    flags = os.O_RDONLY | int(getattr(os, "O_NOFOLLOW", 0)) | int(getattr(os, "O_BINARY", 0))
    try:
        return os.open(target, flags)
    except OSError as exc:
        eloop = getattr(errno, "ELOOP", None)
        if eloop is not None and exc.errno == eloop:
            raise HarnessError(ErrorCode.FORBIDDEN, SYMLINK_FORBIDDEN_MSG, HTTP_FORBIDDEN) from exc
        raise


def _read_bounded_target_sync(target: Path, normalized: str) -> tuple[bytes, int]:
    try:
        with os.fdopen(_open_nofollow_read_sync(target), "rb") as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode):
                raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Not a regular file: {normalized}")
            st_mode = stat.S_IMODE(st.st_mode)
            writable = os.access(target, os.W_OK) and (
                os.name != "nt" or bool(st_mode & stat.S_IWUSR)
            )
            if not writable:
                raise HarnessError(ErrorCode.FORBIDDEN, "File is read-only", HTTP_FORBIDDEN)
            if st.st_size > MAX_WRITE_BYTES:
                raise HarnessError(ErrorCode.VALIDATION_ERROR, SIZE_LIMIT_MSG)
            current_bytes = fh.read(MAX_WRITE_BYTES + 1)
    except OSError as exc:
        raise map_preview_fs_error(exc, normalized) from exc
    if len(current_bytes) > MAX_WRITE_BYTES:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, SIZE_LIMIT_MSG)
    return current_bytes, st_mode


def _replace_with_retry_sync(tmp_path: Path, target: Path, normalized: str) -> None:
    waiter = threading.Event()
    for delay in (*WIN_REPLACE_DELAYS_SEC, None):
        try:
            os.replace(tmp_path, target)
            return
        except PermissionError as exc:
            winerr = getattr(exc, "winerror", None)
            if os.name != "nt" or (winerr is not None and winerr not in WIN_TRANSIENT_LOCK_ERRNOS):
                raise
            if delay is None:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"File is temporarily locked; retry saving: {normalized}",
                    HTTP_CONFLICT,
                ) from exc
            waiter.wait(delay)


def _cleanup_temp_sync(tmp_path: Path) -> None:
    with suppress(OSError):
        os.chmod(tmp_path, stat.S_IWRITE | stat.S_IREAD)
    waiter = threading.Event()
    for delay in (*WIN_UNLINK_DELAYS_SEC, None):
        try:
            os.unlink(tmp_path)
            return
        except PermissionError:
            if os.name != "nt" or delay is None:
                return
            waiter.wait(delay)
        except OSError:
            return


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
            view, written = memoryview(encoded), 0
            while written < len(encoded):
                written += os.write(fd, view[written:])
            os.fsync(fd)
            written_stat = os.fstat(fd)
        finally:
            os.close(fd)
        try:
            os.chmod(tmp_path, st_mode)
        except OSError as exc:
            if os.name != "nt" and st_mode != TEMP_FILE_MODE:
                raise map_preview_fs_error(exc, normalized) from exc
        _replace_with_retry_sync(tmp_path, target, normalized)
        created = False
        return written_stat
    except OSError as exc:
        raise map_preview_fs_error(exc, normalized) from exc
    finally:
        if created:
            _cleanup_temp_sync(tmp_path)


def _write_file_sync(
    base_root: Path,
    repo_root: Path,
    req: WriteWorkspaceFileRequest,
    normalized: str,
    write_lock: threading.Lock | None = None,
) -> WriteWorkspaceFileResponse:
    with write_lock if write_lock is not None else nullcontext():
        root_resolved = base_root.resolve()
        wt_id = req.worktree_id
        target = _resolve_writable_target_sync(root_resolved, repo_root, wt_id, normalized)
        encoded = _validate_payload(req.content)
        if not req.force_overwrite and not (req.expected_etag and req.expected_etag.strip()):
            raise HarnessError(ErrorCode.CONFLICT, ETAG_CONFLICT_MSG, HTTP_CONFLICT)
        current_bytes, st_mode = _read_bounded_target_sync(target, normalized)
        if _is_binary_bytes(current_bytes):
            msg = f"Cannot write to binary file: {normalized}"
            raise HarnessError(ErrorCode.VALIDATION_ERROR, msg)
        cur_etag = hashlib.sha256(current_bytes).hexdigest()
        if not req.force_overwrite and req.expected_etag != cur_etag:
            raise HarnessError(ErrorCode.CONFLICT, ETAG_CONFLICT_MSG, HTTP_CONFLICT)
        if has_symlink_component(root_resolved, normalized):
            raise HarnessError(ErrorCode.FORBIDDEN, SYMLINK_FORBIDDEN_MSG, HTTP_FORBIDDEN)
        new_stat = _atomic_write_sync(target, encoded, st_mode, normalized)
        return WriteWorkspaceFileResponse(
            rel_path=normalized,
            worktree_id=wt_id,
            size=new_stat.st_size,
            line_count=len(req.content.splitlines()),
            etag=hashlib.sha256(encoded).hexdigest(),
            mtime_ns=new_stat.st_mtime_ns,
        )


async def write_workspace_file(
    repo_root: Path,
    req: WriteWorkspaceFileRequest,
    write_lock: threading.Lock | None = None,
) -> WriteWorkspaceFileResponse:
    normalized = normalize_rel_path(req.path)
    if not normalized:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "File path must not be empty")
    assert_safe_preview_segments(normalized.split("/"))
    base_root, _ = await resolve_base_root(repo_root, req.worktree_id)
    return await asyncio.to_thread(
        _write_file_sync, base_root, repo_root, req, normalized, write_lock
    )
