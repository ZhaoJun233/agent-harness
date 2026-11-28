"""跨平台伪终端（Windows ConPTY / POSIX ptyprocess）与整棵子进程树强杀适配器。"""

from __future__ import annotations

import asyncio
import os
import signal
import sys
from collections.abc import Mapping, Sequence
from contextlib import suppress
from pathlib import Path
from typing import Protocol

from models.errors import ErrorCode, HarnessError

if sys.platform == "win32":
    import winpty  # type: ignore[import-not-found]
else:
    import ptyprocess  # type: ignore[import-not-found]

SIGTERM_GRACE_SEC = 0.25
WINPTY_KEEPALIVE_TOKEN = "0011Ignore"
WIN_CREATE_NO_WINDOW = 0x08000000


def _pty_io_errors() -> tuple[type[BaseException], ...]:
    if sys.platform == "win32":
        win_err = getattr(winpty, "WinptyError", OSError)
        return (EOFError, OSError, win_err)
    return (EOFError, OSError)


class _RawPtyProtocol(Protocol):
    @property
    def pid(self) -> int: ...

    @property
    def exitstatus(self) -> int | None: ...

    def read(self, size: int = 1024) -> str | bytes: ...
    def write(self, s: str) -> object: ...
    def setwinsize(self, rows: int, cols: int) -> None: ...
    def wait(self) -> int | None: ...
    def close(self, force: bool = True) -> None: ...


def _killpg_posix(pid: int) -> None:
    getpgid = getattr(os, "getpgid", None)
    killpg = getattr(os, "killpg", None)
    if not callable(getpgid) or not callable(killpg):
        return
    try:
        pgid = getpgid(pid)
    except OSError:
        pgid = pid
    with suppress(ProcessLookupError, PermissionError):
        killpg(pgid, signal.SIGTERM)


def _force_killpg_posix(pid: int) -> None:
    getpgid = getattr(os, "getpgid", None)
    killpg = getattr(os, "killpg", None)
    sigkill = getattr(signal, "SIGKILL", signal.SIGTERM)
    if not callable(getpgid) or not callable(killpg):
        return
    try:
        pgid = getpgid(pid)
    except OSError:
        pgid = pid
    with suppress(ProcessLookupError, PermissionError):
        killpg(pgid, sigkill)


async def terminate_process_tree(pid: int | None) -> None:
    if pid is None or pid <= 0:
        return
    if os.name == "nt":
        proc = await asyncio.create_subprocess_exec(
            "taskkill",
            "/F",
            "/T",
            "/PID",
            str(pid),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            creationflags=WIN_CREATE_NO_WINDOW,
        )
        await asyncio.shield(proc.wait())
        return
    _killpg_posix(pid)
    await asyncio.sleep(SIGTERM_GRACE_SEC)
    _force_killpg_posix(pid)


def _spawn_raw_sync(
    argv: Sequence[str], cwd: Path, env: Mapping[str, str], dims: tuple[int, int]
) -> _RawPtyProtocol:
    rows, cols = dims
    cmd_list = [str(part) for part in argv]
    if sys.platform == "win32":
        raw = winpty.PtyProcess.spawn(  # type: ignore[attr-defined]
            cmd_list, cwd=str(cwd), env=dict(env), dimensions=(rows, cols)
        )
        return raw  # type: ignore[return-value]
    raw = ptyprocess.PtyProcessUnicode.spawn(  # type: ignore[attr-defined]
        cmd_list, cwd=str(cwd), env=dict(env), dimensions=(rows, cols)
    )
    return raw  # type: ignore[return-value]


def read_pty_chunk_sync(raw: _RawPtyProtocol, size: int) -> str:
    io_errors = _pty_io_errors()
    while True:
        try:
            chunk = raw.read(size)
        except io_errors:
            return ""
        text = (
            chunk.decode("utf-8", errors="replace") if isinstance(chunk, bytes) else (chunk or "")
        )
        # winpty 30 秒空闲心跳帧 0011Ignore 可能与真实输出粘包，需剥离且避免误判 EOF
        if sys.platform == "win32" and WINPTY_KEEPALIVE_TOKEN in text:
            text = text.replace(WINPTY_KEEPALIVE_TOKEN, "")
        if text:
            return text
        alive_fn = getattr(raw, "isalive", None)
        if not callable(alive_fn):
            return ""
        try:
            if not alive_fn():
                return ""
        except io_errors:
            return ""


def _close_wait_sync(raw: _RawPtyProtocol) -> int:
    io_errors = _pty_io_errors()
    inner_pty = getattr(raw, "pty", None)
    cancel_io = getattr(inner_pty, "cancel_io", None)
    if callable(cancel_io):
        with suppress(*io_errors):
            cancel_io()
    with suppress(*io_errors):
        raw.close(force=True)
    with suppress(*io_errors):
        waited = raw.wait()
        if isinstance(waited, int):
            return waited
    if isinstance(raw.exitstatus, int):
        return raw.exitstatus
    sig = getattr(raw, "signalstatus", None)
    return 128 + sig if isinstance(sig, int) and sig > 0 else 1


async def _cleanup_aborted_spawn(spawn_fut: asyncio.Future[_RawPtyProtocol]) -> None:
    try:
        raw = await spawn_fut
    except BaseException:
        return
    await terminate_process_tree(raw.pid)
    await asyncio.to_thread(_close_wait_sync, raw)


class PtyAdapter:
    def __init__(self) -> None:
        self._raw: _RawPtyProtocol | None = None

    @property
    def pid(self) -> int | None:
        return self._raw.pid if self._raw is not None else None

    async def spawn(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
        dims: tuple[int, int] = (24, 120),
    ) -> None:
        if self._raw is not None:
            raise HarnessError(ErrorCode.PROCESS_ERROR, "PtyAdapter already has an active process")
        loop = asyncio.get_running_loop()
        spawn_fut = loop.run_in_executor(None, _spawn_raw_sync, argv, cwd, dict(env), dims)
        try:
            self._raw = await asyncio.shield(spawn_fut)
        except asyncio.CancelledError:
            await asyncio.shield(_cleanup_aborted_spawn(spawn_fut))
            raise
        except _pty_io_errors() as exc:
            raise HarnessError(ErrorCode.PROCESS_ERROR, f"Failed to spawn PTY: {exc}") from exc

    async def read(self, size: int = 4096) -> str:
        if self._raw is None:
            return ""
        return await asyncio.to_thread(read_pty_chunk_sync, self._raw, size)

    async def write(self, data: str) -> None:
        if self._raw is None or not data:
            return
        raw = self._raw
        io_errors = _pty_io_errors()

        def _write_sync() -> None:
            with suppress(*io_errors):
                raw.write(data)

        await asyncio.to_thread(_write_sync)

    async def resize(self, cols: int, rows: int) -> None:
        if self._raw is None or cols <= 0 or rows <= 0:
            return
        raw = self._raw
        io_errors = _pty_io_errors()

        def _resize_sync() -> None:
            with suppress(*io_errors):
                raw.setwinsize(rows, cols)

        await asyncio.to_thread(_resize_sync)

    async def close_and_wait(self, force_kill: bool = False) -> int:
        if self._raw is None:
            return 0
        raw = self._raw
        self._raw = None
        if force_kill:
            await terminate_process_tree(raw.pid)
        return await asyncio.to_thread(_close_wait_sync, raw)
