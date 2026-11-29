"""基于 OS 内核非阻塞文件锁的工作区独占控制，防止多实例并发篡改同一黑板。"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from contextlib import suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import cast

from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError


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


def _read_owner_hint_sync(owner_path: Path) -> str:
    try:
        raw: object = json.loads(owner_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            mapping = cast(dict[str, object], raw)
            pid = mapping.get("pid")
            port = mapping.get("port")
            return f" (pid={pid}, port={port})"
    except (OSError, ValueError):
        pass
    return ""


def _write_owner_sync(owner_path: Path, api_port: int) -> None:
    payload = {"pid": os.getpid(), "port": api_port, "started_at": datetime.now(UTC).isoformat()}
    tmp = owner_path.with_suffix(".json.tmp")
    with suppress(OSError):
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp, owner_path)


def _acquire_sync(workspace_root: Path, api_port: int) -> int:
    harness_dir = workspace_root / ".harness"
    harness_dir.mkdir(parents=True, exist_ok=True)
    lock_path = harness_dir / "workspace.lock"
    owner_path = harness_dir / "workspace.owner.json"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        _lock_fd_sync(fd)
    except OSError as exc:
        os.close(fd)
        hint = _read_owner_hint_sync(owner_path)
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Workspace '{workspace_root}' is already active in another Harness instance{hint}",
            HTTP_CONFLICT,
        ) from exc
    _write_owner_sync(owner_path, api_port)
    return fd


def _release_sync(fd: int, owner_path: Path) -> None:
    with suppress(OSError):
        owner_path.unlink()
    try:
        _unlock_fd_sync(fd)
    finally:
        with suppress(OSError):
            os.close(fd)


class WorkspaceLock:
    def __init__(self, workspace_root: Path, api_port: int) -> None:
        self._workspace_root = workspace_root
        self._api_port = api_port
        self._fd: int | None = None

    async def __aenter__(self) -> WorkspaceLock:
        fut = asyncio.ensure_future(
            asyncio.to_thread(_acquire_sync, self._workspace_root, self._api_port)
        )
        cancelled: asyncio.CancelledError | None = None
        while not fut.done():
            try:
                await asyncio.shield(fut)
            except asyncio.CancelledError as exc:
                cancelled = exc
            except BaseException:
                raise
        if cancelled is not None:
            owner_path = self._workspace_root / ".harness" / "workspace.owner.json"
            with suppress(BaseException):
                fd = fut.result()
                await asyncio.shield(asyncio.to_thread(_release_sync, fd, owner_path))
            raise cancelled
        self._fd = fut.result()
        return self

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None:
        fd = self._fd
        self._fd = None
        if fd is not None:
            owner_path = self._workspace_root / ".harness" / "workspace.owner.json"
            await asyncio.shield(asyncio.to_thread(_release_sync, fd, owner_path))
