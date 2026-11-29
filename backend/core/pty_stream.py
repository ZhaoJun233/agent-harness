"""PTY 不可中断清理原语、有界输出尾窗、增量 UTF-8 解码与跨块心跳剥离纯函数。"""

from __future__ import annotations

import asyncio
import codecs
from collections import deque
from collections.abc import Coroutine
from pathlib import Path

from pydantic import BaseModel, ConfigDict

MAX_CAPTURE_CHARS = 256_000
MAX_HISTORY_CHARS = 131_072
DEFAULT_ROWS = 24
DEFAULT_COLS = 120


class PtyRunSpec(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    argv: tuple[str, ...]
    cwd: Path
    env: dict[str, str]
    task_timeout_sec: float = 900.0
    verify_cmd: str | None = None
    verify_timeout_sec: float = 300.0
    dims: tuple[int, int] = (DEFAULT_ROWS, DEFAULT_COLS)


class PtyRunResult(BaseModel):
    model_config = ConfigDict(frozen=True)

    main_exit_code: int
    verify_exit_code: int | None = None
    verify_denied: bool = False
    timed_out: bool = False
    killed: bool = False
    main_output: str = ""
    verify_output: str = ""


class SessionBinding(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    agent_id: str
    workspace_root: Path
    worktree_root: Path | None = None
    task_id: str | None = None
    interactive_guard: bool = False
    clear_history: bool = False
    close_hub: bool = False


def append_bounded_history(
    history: dict[str, list[str]], history_len: dict[str, int], agent_id: str, chunk: str
) -> None:
    if not chunk:
        return
    buf = history.setdefault(agent_id, [])
    buf.append(chunk)
    total = history_len.get(agent_id, 0) + len(chunk)
    while total > MAX_HISTORY_CHARS and len(buf) > 1:
        total -= len(buf.pop(0))
    history_len[agent_id] = total


async def await_uninterruptible[T](coro: Coroutine[object, object, T]) -> T:
    task = asyncio.create_task(coro)
    cancelled: asyncio.CancelledError | None = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            cancelled = exc
    result = task.result()
    if cancelled is not None:
        raise cancelled
    return result


class BoundedTextCapture:
    def __init__(self, max_chars: int = MAX_CAPTURE_CHARS) -> None:
        self._max_chars = max_chars
        self._parts: deque[str] = deque()
        self._size = 0

    def append(self, chunk: str) -> None:
        if not chunk:
            return
        if len(chunk) >= self._max_chars:
            self._parts.clear()
            tail = chunk[-self._max_chars :]
            self._parts.append(tail)
            self._size = len(tail)
            return
        self._parts.append(chunk)
        self._size += len(chunk)
        while self._size > self._max_chars and len(self._parts) > 1:
            self._size -= len(self._parts.popleft())

    def render(self) -> str:
        return "".join(self._parts)


def make_utf8_incremental_decoder() -> codecs.IncrementalDecoder:
    return codecs.getincrementaldecoder("utf-8")("replace")


def strip_winpty_keepalive_chunk(text: str, pending_tail: str, token: str) -> tuple[str, str]:
    combined = (pending_tail + text).replace(token, "")
    hold_len = 0
    max_prefix = min(len(combined), len(token) - 1)
    for size in range(max_prefix, 0, -1):
        if token.startswith(combined[-size:]):
            hold_len = size
            break
    if hold_len:
        return combined[:-hold_len], combined[-hold_len:]
    return combined, ""


def flush_tail_state(tail_state: list[str] | None) -> str:
    if not tail_state:
        return ""
    flushed = tail_state[0]
    tail_state[0] = ""
    return flushed


def filter_winpty_chunk(text: str, tail_state: list[str] | None, token: str, is_win: bool) -> str:
    if not is_win:
        return text
    if tail_state is not None:
        pending = tail_state[0] if tail_state else ""
        cleaned, next_tail = strip_winpty_keepalive_chunk(text, pending, token)
        if tail_state:
            tail_state[0] = next_tail
        else:
            tail_state.append(next_tail)
        return cleaned
    return text.replace(token, "")
