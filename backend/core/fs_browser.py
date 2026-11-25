"""跨平台本地盘符与目录安全枚举纯函数（自动跳过无权限系统目录）。"""

from __future__ import annotations

import asyncio
import os
import re
import stat
import sys
from pathlib import Path

from models.errors import HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import DirectoryBrowseResponse
from models.schemas import DirectoryEntry

SKIPPED_DIR_NAMES = frozenset({"$recycle.bin", "system volume information", "recovery", "perflogs"})
BARE_DRIVE_RE = re.compile(r"^[a-zA-Z]:$")
HIDDEN_SYS_ATTRS = getattr(stat, "FILE_ATTRIBUTE_HIDDEN", 2) | getattr(
    stat, "FILE_ATTRIBUTE_SYSTEM", 4
)


def _list_drives_sync() -> tuple[str, ...]:
    if sys.platform != "win32":
        return ("/",)
    return tuple(os.listdrives())


def _has_git_marker(dir_path: str) -> bool:
    try:
        return os.path.exists(os.path.join(dir_path, ".git"))
    except OSError:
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
                    if not entry.is_dir(follow_symlinks=True):
                        continue
                except OSError:
                    continue
                items.append(
                    DirectoryEntry(
                        name=entry.name,
                        path=entry.path,
                        is_git_repo=_has_git_marker(entry.path),
                    )
                )
    except OSError as exc:
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR, f"Cannot access directory: {target}"
        ) from exc
    items.sort(key=lambda item: (not item.is_git_repo, item.name.lower()))
    return tuple(items)


def _normalize_target(raw_path: str | None) -> Path:
    if not raw_path or not raw_path.strip():
        return Path.home()
    cleaned = raw_path.strip()
    if os.name == "nt" and BARE_DRIVE_RE.fullmatch(cleaned):
        cleaned = f"{cleaned}\\"
    return Path(cleaned).expanduser()


def _browse_sync(raw_path: str | None) -> DirectoryBrowseResponse:
    try:
        target = _normalize_target(raw_path)
        resolved = target.resolve()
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
