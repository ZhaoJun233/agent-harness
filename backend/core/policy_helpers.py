"""Git 全局参数解析、严格回环 URL 校验与路径提取纯函数。"""

from __future__ import annotations

import re
from collections.abc import Sequence
from pathlib import Path
from urllib.parse import urlsplit

from core.policy_parsers import strip_token_quotes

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
UPLOAD_SHORT_VALUE_FLAGS = frozenset({"-d", "-H", "-X", "-F", "-T", "-o", "-u", "-A"})
UPLOAD_LONG_VALUE_FLAGS = frozenset(
    {
        "--data",
        "--data-raw",
        "--data-binary",
        "--data-urlencode",
        "--data-ascii",
        "--header",
        "--request",
        "--form",
        "--form-string",
        "--upload-file",
        "--output",
        "--user",
        "--user-agent",
        "--json",
        "--post-data",
        "--post-file",
        "-method",
        "-body",
        "-infile",
        "-headers",
        "-contenttype",
        "-outfile",
    }
)
DISALLOWED_SHORT_FLAGS = frozenset({"-x", "-K", "-:"})
DISALLOWED_LONG_FLAGS = frozenset(
    {"--proxy", "--config", "--next", "--proxy-anyauth", "--proxy-basic", "--proxy-ntlm"}
)
URL_VALUE_FLAGS = frozenset({"--url", "-uri"})
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
MIN_ATTACHED_FLAG_LEN = 2
CLEAN_FORCE_RE = re.compile(r"^-[a-zA-Z]*f")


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


def _collect_upload_targets(tokens: Sequence[str]) -> list[str] | None:
    targets: list[str] = []
    idx = 1
    while idx < len(tokens):
        tok = strip_token_quotes(tokens[idx])
        low = tok.lower()
        if (
            tok in DISALLOWED_SHORT_FLAGS
            or low in DISALLOWED_LONG_FLAGS
            or low.startswith(("--proxy=", "--config="))
            or (len(tok) > MIN_ATTACHED_FLAG_LEN and tok.startswith(("-x", "-K")))
        ):
            return None
        if low.startswith(("--url=", "-uri=")):
            targets.append(strip_token_quotes(tok.split("=", 1)[1]))
        elif low in URL_VALUE_FLAGS:
            if idx + 1 < len(tokens):
                targets.append(strip_token_quotes(tokens[idx + 1]))
            idx += 2
            continue
        elif tok in UPLOAD_SHORT_VALUE_FLAGS or low in UPLOAD_LONG_VALUE_FLAGS:
            idx += 2
            continue
        elif not tok.startswith("-"):
            targets.append(tok)
        idx += 1
    return targets


def is_strict_loopback_upload(tokens: Sequence[str], api_port: int) -> bool:
    targets = _collect_upload_targets(tokens)
    if not targets:
        return False
    for raw_url in targets:
        try:
            parsed = urlsplit(raw_url)
            port = parsed.port
        except ValueError:
            return False
        valid = (
            parsed.scheme.lower() == "http"
            and parsed.username is None
            and parsed.password is None
            and (parsed.hostname or "").lower() in LOOPBACK_HOSTS
            and port == api_port
            and parsed.path == "/api/policy/check"
            and not parsed.query
            and not parsed.fragment
        )
        if not valid:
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
