"""嵌套子 Shell 扫描、括号剥离、内联环境变量前缀与 Shell 包装器解包纯函数。"""

from __future__ import annotations

import os
import re
import shlex
from collections.abc import Sequence
from pathlib import Path
from types import MappingProxyType

from pydantic import BaseModel, ConfigDict

from core.policy_shell import (
    extract_shell_wrapper_payload,
    is_escaped_quote,
    normalize_shell_obfuscation,
    strip_outer_parens_linear,
)
from core.policy_shell import (
    strip_token_quotes as strip_token_quotes,
)

BACKTICK_RE = re.compile(r"`([^`]+)`")
ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
CMD_WRAPPERS = frozenset({"env", "command", "nohup", "exec", "time", "nice", "timeout"})
POSIX_SHELLS = frozenset({"sh", "bash", "zsh", "dash", "ksh", "ash"})
SHELL_WRAPPERS = POSIX_SHELLS | frozenset({"pwsh", "powershell", "cmd"})
WRAPPER_VALUE_FLAGS = MappingProxyType(
    {
        "env": frozenset({"-u", "--unset", "-C", "--chdir"}),
        "nice": frozenset({"-n", "--adjustment"}),
        "timeout": frozenset({"-k", "--kill-after", "-s", "--signal"}),
    }
)
MAX_WRAPPER_DEPTH = 4


class SegmentAnalysis(BaseModel):
    model_config = ConfigDict(frozen=True)

    segments: tuple[str, ...]
    fail_closed_reason: str | None = None


def _scan_dollar_subshell(command: str, start: int) -> tuple[str, int] | None:
    depth, quote, idx = 1, "", start + 2
    while idx < len(command):
        ch = command[idx]
        if quote:
            if ch == quote and not is_escaped_quote(command, idx, quote):
                quote = ""
        elif ch in {'"', "'"} and not is_escaped_quote(command, idx, '"'):
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return command[start + 2 : idx], idx + 1
        idx += 1
    return None


def _update_quote_state(command: str, idx: int, quote: str) -> str:
    ch = command[idx]
    if quote:
        return "" if ch == quote and not is_escaped_quote(command, idx, quote) else quote
    return ch if ch in {'"', "'"} and not is_escaped_quote(command, idx, '"') else ""


def _extract_subshells(command: str, depth: int = 0) -> tuple[list[str], str | None]:
    if depth >= MAX_WRAPPER_DEPTH:
        return [], "Exceeded maximum nested subshell depth"
    found: list[str] = []
    quote, idx = "", 0
    while idx < len(command):
        quote = _update_quote_state(command, idx, quote)
        two = command[idx : idx + 2]
        if (quote != "'" and two == "$(") or (not quote and two in {"<(", ">("}):
            scanned = _scan_dollar_subshell(command, idx)
            if scanned is None:
                return found, "Unclosed subshell expression"
            inner, idx = scanned
            found.append(inner)
            sub_items, reason = _extract_subshells(inner, depth + 1)
            found.extend(sub_items)
            if reason is not None:
                return found, reason
            continue
        if quote != "'" and command[idx] == "`":
            match = BACKTICK_RE.match(command, idx)
            if match and match.group(1):
                found.append(match.group(1))
                idx = match.end()
                continue
        idx += 1
    return found, None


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


def _extract_shell_wrapper_arg(segment: str) -> tuple[str | None, bool]:
    try:
        tokens = shlex.split(segment, posix=os.name != "nt")
        unclosed = False
    except ValueError:
        tokens = segment.split()
        unclosed = True
    cmd_tokens = strip_leading_env_assignments(tokens)
    return extract_shell_wrapper_payload(cmd_tokens, SHELL_WRAPPERS, POSIX_SHELLS), unclosed


def _split_top_level(part: str) -> tuple[list[str], bool]:
    segments: list[str] = []
    buf: list[str] = []
    quote, idx = "", 0
    while idx < len(part):
        ch = part[idx]
        if quote:
            if ch == quote and not is_escaped_quote(part, idx, quote):
                quote = ""
            buf.append(ch)
        elif ch in {'"', "'"} and not is_escaped_quote(part, idx, '"'):
            quote = ch
            buf.append(ch)
        elif ch in {";", "|", "&", "\r", "\n"}:
            piece = strip_outer_parens_linear("".join(buf))
            if piece:
                segments.append(piece)
            buf.clear()
            idx += 2 if part[idx : idx + 2] in {"&&", "||"} else 1
            continue
        else:
            buf.append(ch)
        idx += 1
    tail = strip_outer_parens_linear("".join(buf))
    if tail:
        segments.append(tail)
    return segments, bool(quote)


def _collect_segments_recursive(command: str, depth: int, out: list[str]) -> str | None:
    subshells, sub_reason = _extract_subshells(command, depth)
    fail_reason = sub_reason
    for part in (command, *subshells):
        segs, quote_open = _split_top_level(part)
        if quote_open and fail_reason is None:
            fail_reason = "Unclosed quotes in command"
        for seg in segs:
            out.append(seg)
            inner, inner_unclosed = _extract_shell_wrapper_arg(seg)
            if inner_unclosed and fail_reason is None:
                fail_reason = "Unparseable shell quoting"
            if inner:
                if depth >= MAX_WRAPPER_DEPTH:
                    fail_reason = fail_reason or "Exceeded maximum nested shell wrapper depth"
                else:
                    sub_fail = _collect_segments_recursive(inner, depth + 1, out)
                    fail_reason = fail_reason or sub_fail
    return fail_reason


def analyze_command_segments(command: str) -> SegmentAnalysis:
    deobf = normalize_shell_obfuscation(command)
    candidates = [command, deobf] if deobf != command else [command]
    segments: list[str] = []
    fail_reason: str | None = None
    for item in candidates:
        reason = _collect_segments_recursive(item, 0, segments)
        fail_reason = fail_reason or reason
    return SegmentAnalysis(segments=tuple(dict.fromkeys(segments)), fail_closed_reason=fail_reason)


def split_command_segments(command: str, depth: int = 0) -> tuple[str, ...]:
    if depth > 0:
        segments: list[str] = []
        _collect_segments_recursive(command, depth, segments)
        return tuple(segments)
    return analyze_command_segments(command).segments
