"""最近工作区列表跨实例加锁合并与原子持久化辅助。"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path
from typing import cast
from uuid import uuid4

LOCK_MAX_ATTEMPTS = 200
LOCK_RETRY_SEC = 0.01


def load_recent_workspaces_sync(store_path: Path | None, limit: int) -> list[str]:
    if store_path is None or not store_path.is_file():
        return []
    try:
        raw: object = json.loads(store_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    seen: list[str] = []
    for item in cast(list[object], raw):
        if isinstance(item, str) and item.strip() and item not in seen:
            seen.append(item)
            if len(seen) >= limit:
                break
    return seen


def merge_recent_workspaces(
    active_root: str, disk_items: Sequence[str], memory_recent: Sequence[str], limit: int
) -> list[str]:
    merged: list[str] = [active_root] if active_root else []
    for item in [*disk_items, *memory_recent]:
        if item and item not in merged:
            merged.append(item)
            if len(merged) >= limit:
                break
    return merged[:limit]


def _lock_recent_fd_sync(fd: int) -> None:
    if sys.platform == "win32":
        import msvcrt

        if os.fstat(fd).st_size == 0:
            os.write(fd, b"\0")
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        return
    import fcntl

    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _unlock_recent_fd_sync(fd: int) -> None:
    if sys.platform == "win32":
        import msvcrt

        os.lseek(fd, 0, os.SEEK_SET)
        with suppress(OSError):
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        return
    import fcntl

    with suppress(OSError):
        fcntl.flock(fd, fcntl.LOCK_UN)


def _write_atomic_sync(store_path: Path, items: Sequence[str], limit: int) -> None:
    tmp = store_path.parent / f".{store_path.name}.{os.getpid()}.{uuid4().hex[:8]}.tmp"
    try:
        tmp.write_text(json.dumps(list(items[:limit]), indent=2), encoding="utf-8")
        os.replace(tmp, store_path)
    finally:
        with suppress(OSError):
            tmp.unlink()


def _try_record_sync(
    store_path: Path, active_root: str, memory_recent: Sequence[str], limit: int
) -> list[str] | None:
    store_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = store_path.with_suffix(".lock")
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            _lock_recent_fd_sync(fd)
        except OSError:
            return None
        try:
            disk_items = load_recent_workspaces_sync(store_path, limit)
            merged = merge_recent_workspaces(active_root, disk_items, memory_recent, limit)
            _write_atomic_sync(store_path, merged, limit)
            return merged
        finally:
            _unlock_recent_fd_sync(fd)
    finally:
        with suppress(OSError):
            os.close(fd)


async def load_recent_workspaces(store_path: Path | None, limit: int) -> list[str]:
    return await asyncio.to_thread(load_recent_workspaces_sync, store_path, limit)


async def save_recent_workspaces(store_path: Path | None, items: Sequence[str], limit: int) -> None:
    if store_path is None:
        return
    await record_recent_workspace(store_path, items[0] if items else "", items, limit)


async def record_recent_workspace(
    store_path: Path | None, active_root: str, memory_recent: Sequence[str], limit: int
) -> list[str]:
    if store_path is None:
        return merge_recent_workspaces(active_root, (), memory_recent, limit)
    for _ in range(LOCK_MAX_ATTEMPTS):
        try:
            merged = await asyncio.to_thread(
                _try_record_sync, store_path, active_root, memory_recent, limit
            )
            if merged is not None:
                return merged
        except OSError:
            if await asyncio.to_thread(store_path.is_dir):
                break
        await asyncio.sleep(LOCK_RETRY_SEC)
    disk_items = await load_recent_workspaces(store_path, limit)
    return merge_recent_workspaces(active_root, disk_items, memory_recent, limit)
