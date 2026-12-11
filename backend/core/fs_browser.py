"""跨平台本地盘符与目录安全枚举纯函数（自动跳过无权限系统目录）。"""

from __future__ import annotations

import asyncio
import os
import re
import stat
import sys
from pathlib import Path, PurePosixPath
from types import MappingProxyType

from core.local_discovery import local_path
from models.errors import (
    HTTP_BAD_REQUEST,
    HTTP_FORBIDDEN,
    HTTP_NOT_FOUND,
    ErrorCode,
    HarnessError,
)
from models.requests import DirectoryBrowseResponse
from models.schemas import WIN_RESERVED_DEVICE_NAMES, DirectoryEntry

SKIPPED_DIR_NAMES = frozenset({"$recycle.bin", "system volume information", "recovery", "perflogs"})
BARE_DRIVE_RE = re.compile(r"^[a-zA-Z]:$")
WINDOWS_DRIVE_RE = re.compile(r"^[a-zA-Z]:")
MAX_BROWSE_ENTRIES = 500
HIDDEN_SYS_ATTRS = getattr(stat, "FILE_ATTRIBUTE_HIDDEN", 2) | getattr(
    stat, "FILE_ATTRIBUTE_SYSTEM", 4
)
PREVIEW_BLOCKED_DIRS = frozenset({".git", ".harness"})
SENSITIVE_EXACT = frozenset({".env", ".envrc", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"})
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
    if lower in SENSITIVE_EXACT or lower.startswith(".env"):
        return True
    if lower.startswith(("id_rsa.", "id_ed25519.", "id_ecdsa.", "id_dsa.")):
        return True
    return lower.endswith(SENSITIVE_SUFFIXES)


def has_sensitive_segment(parts: tuple[str, ...] | list[str]) -> bool:
    return any(is_sensitive_filename(part) for part in parts if part)


def infer_language(name: str) -> str:
    return LANG_MAP.get(Path(name).suffix.lower(), "plaintext")


def assert_safe_preview_segments(parts: tuple[str, ...] | list[str]) -> None:
    if any(part.lower() == ".lockbay" for part in parts):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Access to .lockbay paths is forbidden", HTTP_FORBIDDEN
        )
    if any(part.lower() in PREVIEW_BLOCKED_DIRS for part in parts if part):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Access to .git and .harness paths is forbidden", HTTP_FORBIDDEN
        )


def _is_reserved_device_name(part: str) -> bool:
    return part.split(".", 1)[0].rstrip(" ").upper() in WIN_RESERVED_DEVICE_NAMES


def _assert_safe_rel_parts(parts: list[str]) -> None:
    if any(":" in part for part in parts):
        raise HarnessError(ErrorCode.FORBIDDEN, "Invalid colon in path", HTTP_FORBIDDEN)
    if any(_is_reserved_device_name(part) for part in parts):
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Reserved device name in path is not allowed", HTTP_FORBIDDEN
        )


def normalize_rel_path(raw: str) -> str:
    if "\r" in raw or "\n" in raw or "\x00" in raw:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "Invalid control character in path")
    if not raw.strip():
        return ""
    raw_slashed = raw.replace("\\", "/")
    raw_segs = raw_slashed.split("/")
    if any(p not in ("", ".", "..") and (p[-1] == "." or p[-1].isspace()) for p in raw_segs):
        raise HarnessError(
            ErrorCode.FORBIDDEN,
            "Trailing dot or space in path segment is not allowed",
            HTTP_FORBIDDEN,
        )
    cleaned = raw_slashed.strip()
    if cleaned == ".":
        return ""
    if cleaned.startswith("/") or WINDOWS_DRIVE_RE.match(cleaned):
        raise HarnessError(ErrorCode.FORBIDDEN, "Absolute paths are not allowed", HTTP_FORBIDDEN)
    posix = PurePosixPath(cleaned)
    if ".." in posix.parts:
        raise HarnessError(ErrorCode.FORBIDDEN, "Path traversal is not allowed", HTTP_FORBIDDEN)
    parts = [p for p in posix.parts if p not in ("", ".")]
    _assert_safe_rel_parts(parts)
    return "/".join(parts)


def has_symlink_component(root_resolved: Path, normalized: str) -> bool:
    if not normalized:
        return False
    cursor = root_resolved
    for part in normalized.split("/"):
        cursor = cursor / part
        if os.path.islink(cursor) or os.path.isjunction(cursor):
            return True
    return False


def map_preview_fs_error(exc: OSError, normalized: str) -> HarnessError:
    if isinstance(exc, PermissionError):
        return HarnessError(ErrorCode.FORBIDDEN, f"Permission denied: {normalized}", HTTP_FORBIDDEN)
    if isinstance(exc, FileNotFoundError):
        return HarnessError(ErrorCode.NOT_FOUND, f"Path not found: {normalized}", HTTP_NOT_FOUND)
    return HarnessError(
        ErrorCode.VALIDATION_ERROR, f"Filesystem error for '{normalized}': {exc}", HTTP_BAD_REQUEST
    )


def decode_utf8_chunk(chunk: bytes, cut_bytes: bool) -> str | None:
    max_trim = 4 if cut_bytes else 1
    for trim in range(max_trim):
        view = chunk[: len(chunk) - trim] if trim else chunk
        try:
            return view.decode("utf-8")
        except UnicodeDecodeError:
            continue
    return None


def _list_drives_sync() -> tuple[str, ...]:
    return tuple(os.listdrives()) if sys.platform == "win32" else ("/",)


def _local_child(path: Path) -> Path:
    return local_path(path) if path.is_symlink() or os.path.isjunction(path) else path


def _has_git_marker(directory: Path) -> bool:
    try:
        return _local_child(directory / ".git").exists()
    except (OSError, RuntimeError, HarnessError):
        return False


def _is_skipped_entry(entry: os.DirEntry[str]) -> bool:
    name = entry.name
    if name.startswith((".", "$")) or name.lower() in SKIPPED_DIR_NAMES:
        return True
    if os.name != "nt":
        return False
    try:
        attrs = int(getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0))
    except OSError:
        return True
    return bool(attrs & HIDDEN_SYS_ATTRS)


def _scan_entries_sync(target: Path) -> tuple[DirectoryEntry, ...]:
    items: list[DirectoryEntry] = []
    try:
        with os.scandir(target) as it:
            for entry in it:
                if _is_skipped_entry(entry):
                    continue
                try:
                    directory = _local_child(Path(entry.path))
                    if not directory.is_dir():
                        continue
                except (OSError, RuntimeError, HarnessError):
                    continue
                items.append(
                    DirectoryEntry(
                        name=entry.name,
                        path=entry.path,
                        is_git_repo=_has_git_marker(directory),
                    )
                )
    except OSError as exc:
        message = f"Cannot access directory: {target}"
        raise HarnessError(ErrorCode.VALIDATION_ERROR, message) from exc
    items.sort(key=lambda item: (not item.is_git_repo, item.name.lower()))
    return tuple(items[:MAX_BROWSE_ENTRIES])


def _normalize_target(raw_path: str | None) -> Path:
    if raw_path is not None and "\x00" in raw_path:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "Invalid control character in path")
    if not raw_path or not raw_path.strip():
        return Path.home()
    cleaned = raw_path.strip()
    if cleaned.replace("\\", "/").startswith("//"):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "UNC network paths are not supported")
    if os.name == "nt" and BARE_DRIVE_RE.fullmatch(cleaned):
        cleaned = f"{cleaned}\\"
    return Path(cleaned).expanduser()


def _browse_sync(raw_path: str | None) -> DirectoryBrowseResponse:
    try:
        target = _normalize_target(raw_path)
        resolved = local_path(target).resolve()
        is_dir = resolved.is_dir()
    except (ValueError, RuntimeError) as exc:
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR, f"Invalid directory path: {raw_path}"
        ) from exc
    except OSError as exc:
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Cannot resolve directory: {raw_path}", HTTP_NOT_FOUND
        ) from exc
    if not is_dir:
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Directory does not exist: {resolved}", HTTP_NOT_FOUND
        )
    parent = str(resolved.parent) if resolved.parent != resolved else None
    return DirectoryBrowseResponse(
        current_path=str(resolved),
        parent_path=parent,
        drives=_list_drives_sync(),
        entries=_scan_entries_sync(resolved),
    )


async def browse_directory(raw_path: str | None = None) -> DirectoryBrowseResponse:
    return await asyncio.to_thread(_browse_sync, raw_path)
