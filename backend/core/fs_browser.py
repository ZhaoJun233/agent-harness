"""跨平台本地盘符与目录安全枚举纯函数（自动跳过无权限系统目录）。"""

from __future__ import annotations

import asyncio
import os
import string
from pathlib import Path

from models.errors import HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import DirectoryBrowseResponse
from models.schemas import DirectoryEntry

SKIPPED_DIR_NAMES = frozenset({"$recycle.bin", "system volume information", "recovery", "perflogs"})


def _list_drives_sync() -> tuple[str, ...]:
    if os.name != "nt":
        return ("/",)
    drives: list[str] = []
    for letter in string.ascii_uppercase:
        candidate = f"{letter}:\\"
        try:
            if os.path.exists(candidate):
                drives.append(candidate)
        except OSError:
            continue
    return tuple(drives)


def _has_git_marker(dir_path: str) -> bool:
    try:
        return os.path.exists(os.path.join(dir_path, ".git"))
    except OSError:
        return False


def _scan_entries_sync(target: Path) -> tuple[DirectoryEntry, ...]:
    items: list[DirectoryEntry] = []
    try:
        with os.scandir(target) as it:
            for entry in it:
                name = entry.name
                if name.startswith(".") or name.lower() in SKIPPED_DIR_NAMES:
                    continue
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                items.append(
                    DirectoryEntry(
                        name=name,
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


def _browse_sync(raw_path: str | None) -> DirectoryBrowseResponse:
    target = Path(raw_path).expanduser() if raw_path and raw_path.strip() else Path.home()
    try:
        resolved = target.resolve()
        is_dir = resolved.is_dir()
    except OSError as exc:
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Cannot resolve directory: {target}", HTTP_NOT_FOUND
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
