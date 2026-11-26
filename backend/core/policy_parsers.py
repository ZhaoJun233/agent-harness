"""嵌套子 Shell 扫描、括号剥离、内联环境变量前缀与 Shell 包装器解包纯函数。"""

from __future__ import annotations

import os
import re
import shlex
from collections.abc import Sequence
from pathlib import Path
from types import MappingProxyType

BACKTICK_RE = re.compile(r"`([^`]+)`")
ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
CMD_WRAPPERS = frozenset({"env", "command", "nohup", "exec", "time", "nice", "timeout"})
POSIX_SHELLS = frozenset({"sh", "bash", "zsh", "dash", "ksh", "ash"})
SHELL_WRAPPERS = POSIX_SHELLS | frozenset({"pwsh", "powershell", "cmd"})
POSIX_SHELL_C_RE = re.compile(r"^-[a-zA-Z]*c$")
WRAPPER_VALUE_FLAGS = MappingProxyType(
    {
        "env": frozenset({"-u", "--unset", "-C", "--chdir"}),
        "nice": frozenset({"-n", "--adjustment"}),
        "timeout": frozenset({"-k", "--kill-after", "-s", "--signal"}),
    }
)
MAX_WRAPPER_DEPTH = 4


def strip_token_quotes(token: str) -> str:
    return token.strip("\"'")


def _scan_dollar_subshell(command: str, start: int) -> tuple[str, int] | None:
    depth, quote, idx = 1, "", start + 2
    while idx < len(command):
        ch = command[idx]
        if quote:
            if ch == quote and command[idx - 1] != "\\":
                quote = ""
        elif ch in {'"', "'"}:
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return command[start + 2 : idx], idx + 1
        idx += 1
    return None


def _extract_subshells(command: str, depth: int = 0) -> list[str]:
    if depth >= MAX_WRAPPER_DEPTH:
        return []
    found: list[str] = []
    in_single, idx = False, 0
    while idx < len(command):
        ch = command[idx]
        if ch == "'" and (idx == 0 or command[idx - 1] != "\\"):
            in_single = not in_single
        elif not in_single and command[idx : idx + 2] == "$(":
            scanned = _scan_dollar_subshell(command, idx)
            if scanned is not None:
                inner, next_idx = scanned
                found.append(inner)
                found.extend(_extract_subshells(inner, depth + 1))
                idx = next_idx
                continue
        elif not in_single and ch == "`":
            match = BACKTICK_RE.match(command, idx)
            if match and match.group(1):
                found.append(match.group(1))
                idx = match.end()
                continue
        idx += 1
    return found


def _has_matching_outer_parens(text: str) -> bool:
    depth, quote = 0, ""
    for idx, ch in enumerate(text):
        if quote:
            if ch == quote and text[idx - 1] != "\\":
                quote = ""
        elif ch in {'"', "'"}:
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0 and idx < len(text) - 1:
                return False
    return depth == 0


def _strip_outer_parens(segment: str) -> str:
    text = segment.strip()
    while text.startswith("(") and text.endswith(")") and _has_matching_outer_parens(text):
        text = text[1:-1].strip()
    return text


def _skip_wrapper_args(head: str, tokens: Sequence[str], idx: int) -> int:
    val_flags = WRAPPER_VALUE_FLAGS.get(head, frozenset())
    while idx < len(tokens):
        opt = strip_token_quotes(tokens[idx])
        if opt in val_flags:
            idx += 2
        elif opt == "--":
            idx += 1
            break
        elif opt.startswith("-"):
            idx += 1
        else:
            break
    if head == "timeout" and idx < len(tokens):
        idx += 1
    return idx


def strip_leading_env_assignments(tokens: Sequence[str]) -> list[str]:
    idx = 0
    while idx < len(tokens):
        tok = strip_token_quotes(tokens[idx])
        if ENV_ASSIGN_RE.match(tok):
            idx += 1
            continue
        head = Path(tok).name.lower().removesuffix(".exe")
        if head in CMD_WRAPPERS:
            idx = _skip_wrapper_args(head, tokens, idx + 1)
            continue
        break
    return list(tokens[idx:])


def _extract_shell_wrapper_arg(segment: str) -> str | None:
    try:
        tokens = shlex.split(segment, posix=os.name != "nt")
    except ValueError:
        tokens = segment.split()
    cmd_tokens = strip_leading_env_assignments(tokens)
    if not cmd_tokens:
        return None
    head = Path(strip_token_quotes(cmd_tokens[0])).name.lower().removesuffix(".exe")
    if head == "eval" and len(cmd_tokens) > 1:
        return " ".join(strip_token_quotes(t) for t in cmd_tokens[1:])
    if head not in SHELL_WRAPPERS:
        return None
    for idx, raw in enumerate(cmd_tokens[1:], start=1):
        flag = strip_token_quotes(raw)
        low = flag.lower()
        matched = (
            bool(POSIX_SHELL_C_RE.match(flag))
            if head in POSIX_SHELLS
            else low in ({"/c", "/k", "-c"} if head == "cmd" else {"-c", "-command", "/c"})
        )
        if matched and idx + 1 < len(cmd_tokens):
            return strip_token_quotes(cmd_tokens[idx + 1])
    return None


def _split_top_level(part: str) -> list[str]:
    segments: list[str] = []
    buf: list[str] = []
    quote, idx = "", 0
    while idx < len(part):
        ch = part[idx]
        if quote:
            if ch == quote:
                quote = ""
            buf.append(ch)
        elif ch in {'"', "'"}:
            quote = ch
            buf.append(ch)
        elif ch in {";", "|", "&", "\r", "\n"}:
            piece = _strip_outer_parens("".join(buf))
            if piece:
                segments.append(piece)
            buf.clear()
            idx += 2 if part[idx : idx + 2] in {"&&", "||"} else 1
            continue
        else:
            buf.append(ch)
        idx += 1
    tail = _strip_outer_parens("".join(buf))
    if tail:
        segments.append(tail)
    return segments


def split_command_segments(command: str, depth: int = 0) -> tuple[str, ...]:
    raw_parts = [command, *_extract_subshells(command)]
    segments: list[str] = []
    for part in raw_parts:
        for seg in _split_top_level(part):
            segments.append(seg)
            if depth < MAX_WRAPPER_DEPTH:
                inner = _extract_shell_wrapper_arg(seg)
                if inner:
                    segments.extend(split_command_segments(inner, depth + 1))
    return tuple(segments)
