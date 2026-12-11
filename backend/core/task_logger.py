"""任务跨轮次运行日志安全落盘、分隔横幅写入与 ANSI 清洗读取纯函数。"""

from __future__ import annotations

import asyncio
import os
import re
import stat
from pathlib import Path

from core.compressor import strip_ansi
from models.errors import HTTP_FORBIDDEN, HTTP_INTERNAL_ERROR, ErrorCode, HarnessError
from models.schemas import SAFE_ID_PATTERN

SAFE_TASK_ID_RE = re.compile(SAFE_ID_PATTERN)
MAX_READ_LOG_BYTES = 512 * 1024


def _log_file_path(repo_root: Path, task_id: str) -> Path:
    if not SAFE_TASK_ID_RE.fullmatch(task_id):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid task_id for log: '{task_id}'")
    return repo_root / ".harness" / "logs" / f"{task_id}.log"


def _prompt_file_path(repo_root: Path, task_id: str) -> Path:
    if not SAFE_TASK_ID_RE.fullmatch(task_id):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid task_id for prompt: '{task_id}'")
    return repo_root / ".harness" / "prompts" / f"{task_id}.md"


def _plain_artifact(path: Path) -> None:
    for part in (path.parent.parent, path.parent, path):
        if part.is_symlink() or os.path.isjunction(part):
            raise HarnessError(
                ErrorCode.FORBIDDEN, "Task artifact contains a redirect", HTTP_FORBIDDEN
            )


def _open_artifact(path: Path, flags: int) -> int:
    _plain_artifact(path)
    fd = os.open(
        path,
        flags
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_BINARY", 0),
        0o600,
    )
    try:
        st = os.fstat(fd)
        _plain_artifact(path)
        if not (
            stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and os.path.samestat(st, path.lstat())
        ):
            raise HarnessError(
                ErrorCode.FORBIDDEN,
                "Task artifact must be a single-link regular file",
                HTTP_FORBIDDEN,
            )
    except BaseException:
        os.close(fd)
        raise
    return fd


def _append_text_sync(log_path: Path, text: str) -> None:
    _plain_artifact(log_path)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with os.fdopen(
        _open_artifact(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND),
        "a",
        encoding="utf-8",
        errors="replace",
    ) as fp:
        fp.write(text)


def replace_task_prompt(path: Path, content: str) -> None:
    _plain_artifact(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # Opening with O_TRUNC would modify another hard link before we can reject it.
    with os.fdopen(_open_artifact(path, os.O_WRONLY | os.O_CREAT), "wb") as fp:
        fp.truncate(0)
        fp.write(content.encode("utf-8"))


def _read_clean_sync(log_path: Path) -> str:
    try:
        fd = _open_artifact(log_path, os.O_RDONLY)
    except FileNotFoundError:
        return ""
    with os.fdopen(fd, "rb") as fp:
        size = os.fstat(fd).st_size
        fp.seek(max(0, size - MAX_READ_LOG_BYTES))
        raw = fp.read(min(size, MAX_READ_LOG_BYTES))
    text = raw.decode("utf-8", errors="replace")
    if size <= MAX_READ_LOG_BYTES:
        return strip_ansi(text.replace("\r\n", "\n").replace("\r", "\n"))
    nl = text.find("\n")
    tail = text[nl + 1 :] if nl != -1 else text
    return "[... earlier log truncated ...]\n" + strip_ansi(tail)


def _delete_log_sync(log_path: Path, prompt_path: Path) -> None:
    try:
        _plain_artifact(log_path)
        os.unlink(log_path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        raise HarnessError(
            ErrorCode.INTERNAL_ERROR,
            f"Failed to delete task log '{log_path.name}': {exc}",
            HTTP_INTERNAL_ERROR,
        ) from exc
    try:
        _plain_artifact(prompt_path)
        os.unlink(prompt_path)
    except (HarnessError, OSError):
        return


async def append_round_banner(
    repo_root: Path, task_id: str, round_num: int, label: str = ""
) -> None:
    log_path = _log_file_path(repo_root, task_id)
    suffix = f" ({label})" if label else ""
    banner = f"\n=== Round {round_num}{suffix} ===\n"
    await asyncio.to_thread(_append_text_sync, log_path, banner)


async def append_task_log(repo_root: Path, task_id: str, chunk: str) -> None:
    if not chunk:
        return
    log_path = _log_file_path(repo_root, task_id)
    await asyncio.to_thread(_append_text_sync, log_path, chunk)


async def read_clean_task_log(repo_root: Path, task_id: str) -> str:
    log_path = _log_file_path(repo_root, task_id)
    return await asyncio.to_thread(_read_clean_sync, log_path)


async def delete_task_log(repo_root: Path, task_id: str) -> None:
    log_path = _log_file_path(repo_root, task_id)
    prompt_path = _prompt_file_path(repo_root, task_id)
    await asyncio.to_thread(_delete_log_sync, log_path, prompt_path)
