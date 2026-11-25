"""ANSI 控制序列剥离与终端/验收输出紧凑摘要纯函数。"""

from __future__ import annotations

import re

OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
CSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
ESC_TWO_CHAR_RE = re.compile(r"\x1b[@-Z\\-_]")
DEFAULT_SUMMARY_CHARS = 1200
HEAD_RATIO_NUM = 1
HEAD_RATIO_DEN = 3
TAIL_MIN_CHARS = 120
TRUNCATION_MARKER = "\n...(truncated)...\n"


def strip_ansi(raw_text: str) -> str:
    if not raw_text:
        return ""
    cleaned = OSC_RE.sub("", raw_text)
    cleaned = CSI_RE.sub("", cleaned)
    cleaned = ESC_TWO_CHAR_RE.sub("", cleaned)
    cleaned = cleaned.replace("\x00", "").replace("\x07", "")
    cleaned = cleaned.replace("\r\n", "\n")
    normalized_lines = [line.rsplit("\r", 1)[-1] for line in cleaned.split("\n")]
    return "\n".join(normalized_lines)


def summarize_output(raw_text: str, max_chars: int = DEFAULT_SUMMARY_CHARS) -> str:
    cleaned = strip_ansi(raw_text).strip()
    if not cleaned:
        return ""
    limit = max(max_chars, TAIL_MIN_CHARS)
    if len(cleaned) <= limit:
        return cleaned
    budget = limit - len(TRUNCATION_MARKER)
    if budget <= 0:
        return cleaned[-limit:]
    head_len = max(0, (budget * HEAD_RATIO_NUM) // HEAD_RATIO_DEN)
    tail_len = max(0, budget - head_len)
    head = cleaned[:head_len].rstrip() if head_len > 0 else ""
    tail = cleaned[-tail_len:].lstrip() if tail_len > 0 else ""
    if not head:
        return tail
    if not tail:
        return head
    return f"{head}{TRUNCATION_MARKER}{tail}"
