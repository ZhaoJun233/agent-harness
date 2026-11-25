"""命令分段拆分、Git 全局参数解析、严格回环 URL 校验与路径提取纯函数。"""

from __future__ import annotations

import re
from collections.abc import Sequence
from pathlib import Path
from urllib.parse import urlsplit

SUBSHELL_RE = re.compile(r"\$\(([^()]+)\)|`([^`]+)`")
URL_RE = re.compile(r"https?://[^\s\"'<>|;&)]+", re.IGNORECASE)
UPLOAD_FLAG_RE = re.compile(
    r"(?:^|\s)(?:-[a-zA-Z]*[dFT]|-X(?:POST|PUT|PATCH|DELETE)?\b|"
    r"--(?:data|data-\w+|form|upload-file|request|json|post-file|post-data)(?:=|\s|$)|"
    r"-(?:Method|Body|InFile)\b)",
    re.IGNORECASE,
)
REDIR_PREFIX_RE = re.compile(r"^(?:[0-9]*[<>]+&?)+")
WIN_SWITCH_RE = re.compile(r"^/[a-zA-Z0-9?]$")
WIN_DRIVE_REL_RE = re.compile(r"^[a-zA-Z]:")
ENV_ESCAPE_MARKERS = (
    "$HOME",
    "${HOME}",
    "$ENV:",
    "%USERPROFILE%",
    "%APPDATA%",
    "%LOCALAPPDATA%",
    "%SYSTEMROOT%",
    "%WINDIR%",
    "%TEMP%",
    "%TMP%",
)
GIT_VALUE_FLAGS = frozenset(
    {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"}
)
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
LOOPBACK_API_PORT = 18420
MIN_ATTACHED_FLAG_LEN = 2
CLEAN_FORCE_RE = re.compile(r"^-[a-zA-Z]*f")


def strip_token_quotes(token: str) -> str:
    return token.strip("\"'")


def _extract_subshells(command: str) -> list[str]:
    found: list[str] = []
    in_single = False
    for idx, ch in enumerate(command):
        if ch == "'" and (idx == 0 or command[idx - 1] != "\\"):
            in_single = not in_single
        elif not in_single and command[idx : idx + 2] == "$(":
            match = SUBSHELL_RE.match(command, idx)
            if match and match.group(1):
                found.append(match.group(1))
        elif not in_single and ch == "`":
            match = SUBSHELL_RE.match(command, idx)
            if match and match.group(2):
                found.append(match.group(2))
    return found


def split_command_segments(command: str) -> tuple[str, ...]:
    raw_parts = [command, *_extract_subshells(command)]
    segments: list[str] = []
    for part in raw_parts:
        buf: list[str] = []
        quote = ""
        idx = 0
        while idx < len(part):
            ch = part[idx]
            if quote:
                if ch == quote:
                    quote = ""
                buf.append(ch)
                idx += 1
                continue
            if ch in {'"', "'"}:
                quote = ch
                buf.append(ch)
                idx += 1
                continue
            if ch in {";", "|", "&", "\r", "\n"}:
                piece = "".join(buf).strip()
                if piece:
                    segments.append(piece)
                buf.clear()
                step = 2 if part[idx : idx + 2] in {"&&", "||"} else 1
                idx += step
                continue
            buf.append(ch)
            idx += 1
        tail = "".join(buf).strip()
        if tail:
            segments.append(tail)
    return tuple(segments)


def _locate_git_subcommand(tokens: Sequence[str]) -> tuple[str, list[str]] | None:
    if not tokens:
        return None
    head = Path(strip_token_quotes(tokens[0])).name.lower()
    if head not in {"git", "git.exe"}:
        return None
    idx = 1
    while idx < len(tokens):
        tok = strip_token_quotes(tokens[idx])
        if tok == "--":
            idx += 1
            break
        if tok in GIT_VALUE_FLAGS:
            idx += 2
            continue
        if tok.startswith(("-C", "-c")) and len(tok) > MIN_ATTACHED_FLAG_LEN:
            idx += 1
            continue
        if tok.startswith("-"):
            idx += 1
            continue
        return tok.lower(), [strip_token_quotes(t) for t in tokens[idx + 1 :]]
    return None


def match_git_danger(tokens: Sequence[str]) -> tuple[str, str] | None:
    located = _locate_git_subcommand(tokens)
    if located is None:
        return None
    subcmd, rest = located
    if subcmd == "push":
        return "git_push", "Pushing changes to remote requires approval"
    if subcmd == "reset" and "--hard" in rest:
        return "destructive_git", "Destructive git history/clean command requires approval"
    if subcmd == "clean" and any(t == "--force" or bool(CLEAN_FORCE_RE.match(t)) for t in rest):
        return "destructive_git", "Destructive git history/clean command requires approval"
    return None


def is_strict_loopback_upload(segment: str) -> bool:
    matches = list(URL_RE.finditer(segment))
    if not matches:
        return False
    for match in matches:
        raw_url = str(match.group(0))
        parsed = urlsplit(raw_url)
        if parsed.username is not None or parsed.password is not None:
            return False
        host = (parsed.hostname or "").lower()
        if host not in LOOPBACK_HOSTS:
            return False
        if parsed.port is not None and parsed.port != LOOPBACK_API_PORT:
            return False
    return True


def extract_candidate_path(raw_token: str) -> str | None:
    cleaned = strip_token_quotes(raw_token)
    cleaned = REDIR_PREFIX_RE.sub("", cleaned).lstrip("@")
    cleaned = strip_token_quotes(cleaned)
    if not cleaned or cleaned in {";", "&&", "||", "|", "&"}:
        return None
    if cleaned.startswith(("http://", "https://", "git@", "ssh://")):
        return None
    if WIN_SWITCH_RE.match(cleaned) or cleaned == "/dev/null":
        return None
    if (
        "=" in cleaned
        and not cleaned.startswith(("/", ".", "~", "\\"))
        and not WIN_DRIVE_REL_RE.match(cleaned)
    ):
        _, rhs = cleaned.split("=", 1)
        cleaned = strip_token_quotes(rhs).lstrip("@")
    has_hint = (
        ".." in Path(cleaned).parts
        or cleaned.startswith(("~", "/", "\\"))
        or bool(WIN_DRIVE_REL_RE.match(cleaned))
        or any(marker in cleaned.upper() for marker in ENV_ESCAPE_MARKERS)
    )
    return cleaned if has_hint else None
