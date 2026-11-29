"""任务跨轮次运行日志安全落盘、分隔横幅写入与 ANSI 清洗读取纯函数。"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

from core.compressor import strip_ansi
from models.errors import HTTP_INTERNAL_ERROR, ErrorCode, HarnessError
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


def _append_text_sync(log_path: Path, text: str) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8", errors="replace") as fp:
        fp.write(text)


def _read_clean_sync(log_path: Path) -> str:
    if not log_path.is_file():
        return ""
    size = log_path.stat().st_size
    if size <= MAX_READ_LOG_BYTES:
        return strip_ansi(log_path.read_text(encoding="utf-8", errors="replace"))
    with log_path.open("rb") as fp:
        fp.seek(size - MAX_READ_LOG_BYTES)
        raw = fp.read(MAX_READ_LOG_BYTES)
    text = raw.decode("utf-8", errors="replace")
    nl = text.find("\n")
    tail = text[nl + 1 :] if nl != -1 else text
    return "[... earlier log truncated ...]\n" + strip_ansi(tail)


def _delete_log_sync(log_path: Path, prompt_path: Path) -> None:
    try:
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
        os.unlink(prompt_path)
    except OSError:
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
