"""跨平台伪终端（Windows ConPTY / POSIX ptyprocess）与整棵子进程树强杀适配器。"""

from __future__ import annotations

import asyncio
import codecs
import os
import signal
import sys
import threading
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from pathlib import Path
from typing import Protocol

from core.presets import sanitize_win_batch_argv
from core.pty_stream import await_uninterruptible, filter_winpty_chunk, flush_tail_state
from models.errors import HTTP_INTERNAL_ERROR, ErrorCode, HarnessError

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


def _signal_pg_posix(pid: int, sig: int) -> None:
    getpgid = getattr(os, "getpgid", None)
    getpgrp = getattr(os, "getpgrp", None)
    killpg = getattr(os, "killpg", None)
    if not callable(getpgid) or not callable(killpg):
        return
    try:
        pgid = getpgid(pid)
    except OSError:
        pgid = pid
    own_pgid = getpgrp() if callable(getpgrp) else None
    if not isinstance(pgid, int) or pgid <= 0 or pgid == own_pgid:
        return
    with suppress(ProcessLookupError, PermissionError):
        killpg(pgid, sig)


async def terminate_process_tree(pid: int | None) -> None:
    if pid is None or pid <= 0 or pid == os.getpid():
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
    _signal_pg_posix(pid, signal.SIGTERM)
    await asyncio.sleep(SIGTERM_GRACE_SEC)
    _signal_pg_posix(pid, getattr(signal, "SIGKILL", signal.SIGTERM))


def _spawn_raw_sync(
    argv: Sequence[str], cwd: Path, env: Mapping[str, str], dims: tuple[int, int]
) -> _RawPtyProtocol:
    rows, cols = dims
    cmd_list = [str(part) for part in argv]
    if sys.platform == "win32":
        safe_argv = sanitize_win_batch_argv(cmd_list)
        raw = winpty.PtyProcess.spawn(  # type: ignore[attr-defined]
            safe_argv, cwd=str(cwd), env=dict(env), dimensions=(rows, cols)
        )
        return raw  # type: ignore[return-value]
    raw = ptyprocess.PtyProcessUnicode.spawn(  # type: ignore[attr-defined]
        cmd_list, cwd=str(cwd), env=dict(env), dimensions=(rows, cols)
    )
    raw.codec_errors = "replace"
    raw.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    return raw  # type: ignore[return-value]


def read_pty_chunk_sync(
    raw: _RawPtyProtocol, size: int, tail_state: list[str] | None = None
) -> str:
    io_errors = _pty_io_errors()
    while True:
        try:
            chunk = raw.read(size)
        except io_errors:
            return flush_tail_state(tail_state)
        raw_text = (
            chunk.decode("utf-8", errors="replace") if isinstance(chunk, bytes) else (chunk or "")
        )
        # winpty 30 秒空闲心跳帧 0011Ignore 可能跨 chunk 粘包，需滑窗剥离且避免误判 EOF
        text = filter_winpty_chunk(
            raw_text, tail_state, WINPTY_KEEPALIVE_TOKEN, sys.platform == "win32"
        )
        if text:
            return text
        alive_fn = getattr(raw, "isalive", None)
        try:
            if not callable(alive_fn) or not alive_fn():
                return flush_tail_state(tail_state)
        except io_errors:
            return flush_tail_state(tail_state)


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
        self._raw_lock = threading.Lock()
        self._tail_state: list[str] = [""]

    @property
    def pid(self) -> int | None:
        with self._raw_lock:
            return self._raw.pid if self._raw is not None else None

    async def spawn(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
        dims: tuple[int, int] = (24, 120),
    ) -> None:
        if self._raw is not None:
            msg = "PtyAdapter already has an active process"
            raise HarnessError(ErrorCode.PROCESS_ERROR, msg, HTTP_INTERNAL_ERROR)
        loop = asyncio.get_running_loop()
        spawn_fut = loop.run_in_executor(None, _spawn_raw_sync, argv, cwd, dict(env), dims)
        try:
            raw = await asyncio.shield(spawn_fut)
            with self._raw_lock:
                self._raw = raw
                self._tail_state = [""]
        except asyncio.CancelledError:
            await asyncio.shield(_cleanup_aborted_spawn(spawn_fut))
            raise
        except _pty_io_errors() as exc:
            raise HarnessError(
                ErrorCode.PROCESS_ERROR, f"Failed to spawn PTY: {exc}", HTTP_INTERNAL_ERROR
            ) from exc

    async def read(self, size: int = 4096) -> str:
        with self._raw_lock:
            raw = self._raw
        if raw is None:
            return ""
        return await asyncio.to_thread(read_pty_chunk_sync, raw, size, self._tail_state)

    async def _run_raw_op(self, raw: _RawPtyProtocol, op: Callable[[], object]) -> None:
        io_errors = _pty_io_errors()

        def _sync() -> None:
            with self._raw_lock:
                if self._raw is not raw:
                    return
                with suppress(*io_errors):
                    op()

        await asyncio.to_thread(_sync)

    async def write(self, data: str) -> None:
        with self._raw_lock:
            raw = self._raw
        if raw is not None and data:
            await self._run_raw_op(raw, lambda: raw.write(data))

    async def resize(self, cols: int, rows: int) -> None:
        with self._raw_lock:
            raw = self._raw
        if raw is not None and cols > 0 and rows > 0:
            await self._run_raw_op(raw, lambda: raw.setwinsize(rows, cols))

    async def close_and_wait(self, force_kill: bool = False) -> int:
        with self._raw_lock:
            raw = self._raw
        if raw is None:
            return 0

        async def _finish() -> int:
            try:
                if force_kill:
                    await terminate_process_tree(raw.pid)
                return await asyncio.to_thread(_close_wait_sync, raw)
            finally:
                with self._raw_lock:
                    if self._raw is raw:
                        self._raw = None

        return await await_uninterruptible(_finish())
