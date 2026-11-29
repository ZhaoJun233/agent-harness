"""Shell 混淆规范化、包装参数全量提取与线性时间括号剥离纯函数。"""

from __future__ import annotations

import re
from collections.abc import Sequence
from pathlib import Path

POSIX_SHELL_C_RE = re.compile(r"^-[a-zA-Z]*c$")
PWSH_EXEC_FLAGS = frozenset({"-c", "-command", "/c", "/command"})
CMD_EXEC_FLAGS = frozenset({"/c", "/k", "-c"})
MIN_SCRIPT_BLOCK_LEN = 2


def strip_token_quotes(token: str) -> str:
    return token.strip("\"'")


def _strip_single_obfuscation_pass(text: str, marker: str) -> str:
    out: list[str] = []
    quote = ""
    idx = 0
    while idx < len(text):
        ch = text[idx]
        if quote:
            if ch == quote and (quote == "'" or idx == 0 or text[idx - 1] != "\\"):
                quote = ""
            elif ch == marker and quote == '"' and idx + 1 < len(text) and text[idx + 1].isalpha():
                idx += 1
                continue
            out.append(ch)
        elif ch in {'"', "'"}:
            quote = ch
            out.append(ch)
        elif ch == marker and idx + 1 < len(text):
            nxt = text[idx + 1]
            if nxt.isalnum() or nxt in "/\\.-":
                idx += 1
                continue
            out.append(ch)
        else:
            out.append(ch)
        idx += 1
    return "".join(out)


def normalize_shell_obfuscation(segment: str) -> str:
    text = segment
    if "^" in text:
        text = _strip_single_obfuscation_pass(text, "^")
    if "`" in text:
        tokens = text.split()
        rebuilt: list[str] = []
        for tok in tokens:
            if (
                "`" in tok
                and tok.count("`") % 2 == 1
                or any(c.isalpha() for c in tok.replace("`", ""))
                and "`" in tok
                and not (tok.startswith("`") and tok.endswith("`"))
            ):
                rebuilt.append(_strip_single_obfuscation_pass(tok, "`"))
            else:
                rebuilt.append(tok)
        text = " ".join(rebuilt)
    return text


def _build_paren_match_map(text: str) -> dict[int, int]:
    stack: list[int] = []
    pairs: dict[int, int] = {}
    quote = ""
    for idx, ch in enumerate(text):
        if quote:
            if ch == quote and (quote == "'" or idx == 0 or text[idx - 1] != "\\"):
                quote = ""
        elif ch in {'"', "'"}:
            quote = ch
        elif ch == "(":
            stack.append(idx)
        elif ch == ")" and stack:
            pairs[stack.pop()] = idx
    return pairs


def strip_outer_parens_linear(segment: str) -> str:
    text = segment.strip()
    if not (text.startswith("(") and text.endswith(")")):
        return text
    pairs = _build_paren_match_map(text)
    lo, hi = 0, len(text) - 1
    while lo < hi:
        while lo <= hi and text[lo].isspace():
            lo += 1
        while lo <= hi and text[hi].isspace():
            hi -= 1
        if lo < hi and text[lo] == "(" and pairs.get(lo) == hi:
            lo += 1
            hi -= 1
            continue
        break
    return text[lo : hi + 1].strip()


def _unwrap_script_block(payload: str) -> str:
    stripped = payload.strip()
    if (
        stripped.startswith("{")
        and stripped.endswith("}")
        and len(stripped) >= MIN_SCRIPT_BLOCK_LEN
    ):
        return stripped[1:-1].strip()
    return stripped


def extract_shell_wrapper_payload(
    cmd_tokens: Sequence[str], shell_wrappers: frozenset[str], posix_shells: frozenset[str]
) -> str | None:
    if not cmd_tokens:
        return None
    head = Path(strip_token_quotes(cmd_tokens[0])).name.lower().removesuffix(".exe")
    if head == "eval" and len(cmd_tokens) > 1:
        return " ".join(strip_token_quotes(t) for t in cmd_tokens[1:])
    if head not in shell_wrappers:
        return None
    for idx, raw in enumerate(cmd_tokens[1:], start=1):
        flag = strip_token_quotes(raw)
        low = flag.lower()
        matched = (
            bool(POSIX_SHELL_C_RE.match(flag))
            if head in posix_shells
            else low in (CMD_EXEC_FLAGS if head == "cmd" else PWSH_EXEC_FLAGS)
        )
        if matched and idx + 1 < len(cmd_tokens):
            joined = " ".join(strip_token_quotes(t) for t in cmd_tokens[idx + 1 :])
            return _unwrap_script_block(joined) if head in {"pwsh", "powershell"} else joined
    if head in {"pwsh", "powershell"}:
        tail = " ".join(strip_token_quotes(t) for t in cmd_tokens[1:]).strip()
        if tail.startswith("{") and tail.endswith("}"):
            return _unwrap_script_block(tail)
    return None
