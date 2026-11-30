"""多工作区常驻清单跨实例加锁持久化与确定性 workspace_id 计算辅助。"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import sys
from collections.abc import Mapping
from contextlib import suppress
from pathlib import Path
from typing import cast
from uuid import uuid4

from pydantic import BaseModel, ConfigDict

MAX_OPEN_WORKSPACES = 8
LOCK_MAX_ATTEMPTS = 200
LOCK_RETRY_SEC = 0.01


class OpenWorkspacesState(BaseModel):
    model_config = ConfigDict(frozen=True)

    open_roots: tuple[str, ...] = ()
    active_root: str | None = None


def workspace_id_for_resolved(resolved: Path) -> str:
    norm = str(resolved)
    return f"ws-{hashlib.sha256(norm.encode('utf-8')).hexdigest()[:12]}"


def physical_root_key(path: Path) -> tuple[int, int] | str:
    st = path.stat()
    return (st.st_dev, st.st_ino) if st.st_ino else str(path.resolve(strict=True))


def compute_workspace_id(path: Path) -> str:
    return workspace_id_for_resolved(path.resolve())


def open_store_path_for(recent_store_path: Path | None) -> Path | None:
    if recent_store_path is None:
        return None
    return recent_store_path.with_name("open_workspaces.json")


def _normalize_open_roots(raw_roots: object, limit: int) -> tuple[str, ...]:
    if not isinstance(raw_roots, list):
        return ()
    seen: list[str] = []
    seen_keys: set[tuple[int, int] | str] = set()
    for item in cast(list[object], raw_roots):
        if not isinstance(item, str) or not item.strip():
            continue
        cleaned = item.strip()
        key: tuple[int, int] | str = cleaned
        if Path(cleaned).is_absolute() and not cleaned.startswith(("\\\\", "//", "\\/", "/\\")):
            with suppress(OSError, ValueError):
                key = physical_root_key(Path(cleaned))
        if key in seen_keys:
            continue
        seen_keys.add(key)
        seen.append(cleaned)
        if len(seen) >= limit:
            break
    return tuple(seen)


def load_open_workspaces_sync(
    store_path: Path | None, limit: int = MAX_OPEN_WORKSPACES
) -> OpenWorkspacesState:
    if store_path is None or not store_path.is_file():
        return OpenWorkspacesState()
    try:
        raw: object = json.loads(store_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return OpenWorkspacesState()
    if not isinstance(raw, Mapping):
        return OpenWorkspacesState()
    mapping = cast(Mapping[str, object], raw)
    roots = _normalize_open_roots(mapping.get("open_roots"), limit)
    raw_active = mapping.get("active_root")
    active = raw_active.strip() if isinstance(raw_active, str) and raw_active.strip() else None
    return OpenWorkspacesState(open_roots=roots, active_root=active)


def _lock_fd_sync(fd: int) -> None:
    if sys.platform == "win32":
        import msvcrt

        if os.fstat(fd).st_size == 0:
            os.write(fd, b"\0")
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        return
    import fcntl

    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _unlock_fd_sync(fd: int) -> None:
    if sys.platform == "win32":
        import msvcrt

        os.lseek(fd, 0, os.SEEK_SET)
        with suppress(OSError):
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        return
    import fcntl

    with suppress(OSError):
        fcntl.flock(fd, fcntl.LOCK_UN)


def _write_atomic_sync(store_path: Path, state: OpenWorkspacesState, limit: int) -> None:
    payload = {
        "open_roots": list(state.open_roots[:limit]),
        "active_root": state.active_root,
    }
    tmp = store_path.parent / f".{store_path.name}.{os.getpid()}.{uuid4().hex[:8]}.tmp"
    try:
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        os.replace(tmp, store_path)
    finally:
        with suppress(OSError):
            tmp.unlink()


def _try_save_sync(store_path: Path, state: OpenWorkspacesState, limit: int) -> bool:
    store_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = store_path.with_suffix(".lock")
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            _lock_fd_sync(fd)
        except OSError:
            return False
        try:
            _write_atomic_sync(store_path, state, limit)
            return True
        finally:
            _unlock_fd_sync(fd)
    finally:
        with suppress(OSError):
            os.close(fd)


async def load_open_workspaces(
    store_path: Path | None, limit: int = MAX_OPEN_WORKSPACES
) -> OpenWorkspacesState:
    return await asyncio.to_thread(load_open_workspaces_sync, store_path, limit)


async def save_open_workspaces(
    store_path: Path | None, state: OpenWorkspacesState, limit: int = MAX_OPEN_WORKSPACES
) -> bool:
    if store_path is None:
        return True
    last_err: OSError | None = None
    for _ in range(LOCK_MAX_ATTEMPTS):
        try:
            if await asyncio.to_thread(_try_save_sync, store_path, state, limit):
                return True
        except OSError as exc:
            last_err = exc
            if await asyncio.to_thread(store_path.is_dir):
                break
        await asyncio.sleep(LOCK_RETRY_SEC)
    logging.getLogger(__name__).warning(
        "Failed to persist open workspaces to %s after %d attempts: %s",
        store_path,
        LOCK_MAX_ATTEMPTS,
        last_err or "lock contention",
    )
    return False
