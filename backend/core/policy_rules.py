"""三级命令风险分级、隔离舱越界检测与本地 CLI Hook 放行纯规则引擎。"""

from __future__ import annotations

import os
import re
import shlex
import shutil
import sys
from collections.abc import Sequence
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from models.schemas import RiskLevel

FORK_BOMB_RE = re.compile(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:")
BLOCKED_CMD_RE = re.compile(
    r"(?:^|[;&|]\s*)(?:mkfs(?:\.\w+)?|diskpart|fdisk|shutdown|reboot|poweroff|halt|bcdedit)\b",
    re.IGNORECASE,
)
FORMAT_DRIVE_RE = re.compile(r"(?:^|[;&|]\s*)format(?:\.com)?\s+[a-zA-Z]:", re.IGNORECASE)
DD_DEVICE_RE = re.compile(r"\bdd\b[^\n;|&]*\bof=/dev/", re.IGNORECASE)
RM_RECURSIVE_RE = re.compile(r"(?:^|\s)(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)")
ROOT_DANGER_TARGETS = frozenset({"/", "/*", "~", "~/", "$HOME", "%SYSTEMROOT%", "%WINDIR%"})
WIN_ROOT_RE = re.compile(r"^[a-zA-Z]:[/\\]?$")
PRIVILEGE_RE = re.compile(r"(?:^|[;&|]\s*)(?:sudo|su|runas|doas)(?:\s|$)", re.IGNORECASE)
GIT_PUSH_RE = re.compile(r"\bgit\b(?:\s+-[cC]\s+\S+)*\s+push\b", re.IGNORECASE)
GIT_DESTRUCTIVE_RE = re.compile(
    r"\bgit\b(?:\s+-[cC]\s+\S+)*\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)",
    re.IGNORECASE,
)
REMOTE_SHELL_RE = re.compile(r"(?:^|[;&|]\s*)(?:scp|sftp|ssh|rsync)\b", re.IGNORECASE)
HTTP_UPLOAD_RE = re.compile(
    r"\b(?:curl|wget|invoke-restmethod|invoke-webrequest|irm|iwr)\b", re.IGNORECASE
)
UPLOAD_FLAG_RE = re.compile(
    r"(?:\s-(?:d|F|T|X)\b|\s--(?:data|data-\w+|form|upload-file|request)\b|"
    r"\s-(?:Method)\s+(?:POST|PUT|PATCH|DELETE)\b)",
    re.IGNORECASE,
)
LOCALHOST_URL_RE = re.compile(
    r"https?://(?:127\.0\.0\.1|localhost)(?::\d+)?(?:/|\b)", re.IGNORECASE
)
WIN_SWITCH_RE = re.compile(r"^/[a-zA-Z0-9?]$")
WIN_DRIVE_PATH_RE = re.compile(r"^[a-zA-Z]:[/\\]")
ENV_ESCAPE_MARKERS = ("$HOME", "${HOME}", "%USERPROFILE%", "%APPDATA%", "%SYSTEMROOT%")
SEPARATORS = frozenset({";", "&&", "||", "|"})


class PolicyDecision(BaseModel):
    model_config = ConfigDict(frozen=True)

    risk_level: RiskLevel
    action_type: str
    reason: str


def _safe_split(command: str) -> list[str]:
    try:
        return shlex.split(command, posix=os.name != "nt")
    except ValueError:
        return command.split()


def _strip_token_quotes(token: str) -> str:
    return token.strip("\"'")


def _is_rm_root_danger(tokens: Sequence[str], command: str) -> bool:
    if not tokens:
        return False
    cmd_name = Path(_strip_token_quotes(tokens[0])).name.lower()
    if cmd_name not in {"rm", "rm.exe", "rmdir", "rd"}:
        return False
    if cmd_name in {"rm", "rm.exe"} and not RM_RECURSIVE_RE.search(command):
        return False
    for raw_tok in tokens[1:]:
        tok = _strip_token_quotes(raw_tok)
        if not tok or tok.startswith("-"):
            continue
        norm = tok.rstrip("/") if len(tok) > 1 else tok
        if tok in ROOT_DANGER_TARGETS or norm in ROOT_DANGER_TARGETS or WIN_ROOT_RE.match(tok):
            return True
    return False


def _is_catastrophic(command: str, tokens: Sequence[str]) -> bool:
    if FORK_BOMB_RE.search(command) or BLOCKED_CMD_RE.search(command):
        return True
    if FORMAT_DRIVE_RE.search(command) or DD_DEVICE_RE.search(command):
        return True
    return _is_rm_root_danger(tokens, command)


def _is_loopback_transfer(command: str) -> bool:
    return bool(LOCALHOST_URL_RE.search(command)) and "http" in command.lower()


def _is_within(path: Path, root: Path) -> bool:
    try:
        return path.resolve().is_relative_to(root.resolve())
    except OSError:
        return False


def _extract_candidate_path(token: str) -> str | None:
    cleaned = _strip_token_quotes(token)
    if not cleaned or cleaned in SEPARATORS:
        return None
    if cleaned.startswith(("http://", "https://", "git@", "ssh://")):
        return None
    if WIN_SWITCH_RE.match(cleaned) or cleaned == "/dev/null":
        return None
    if (
        "=" in cleaned
        and not cleaned.startswith(("/", ".", "~"))
        and not WIN_DRIVE_PATH_RE.match(cleaned)
    ):
        _, rhs = cleaned.split("=", 1)
        cleaned = _strip_token_quotes(rhs)
    has_path_hint = (
        ".." in Path(cleaned).parts
        or cleaned.startswith(("~", "/"))
        or bool(WIN_DRIVE_PATH_RE.match(cleaned))
        or any(marker in cleaned.upper() for marker in ENV_ESCAPE_MARKERS)
    )
    return cleaned if has_path_hint else None


def _is_trusted_executable(target: Path) -> bool:
    try:
        if target == Path(sys.executable).resolve():
            return True
    except OSError:
        return False
    which_hit = shutil.which(target.name)
    if which_hit is None:
        return False
    try:
        return Path(which_hit).resolve() == target
    except OSError:
        return False


def _escapes_sandbox(
    tokens: Sequence[str], cwd: Path, sandbox_root: Path, prompts_dir: Path
) -> bool:
    if not _is_within(cwd, sandbox_root):
        return True
    for idx, raw_tok in enumerate(tokens):
        candidate = _extract_candidate_path(raw_tok)
        if candidate is None:
            continue
        if candidate.startswith("~") or any(m in candidate.upper() for m in ENV_ESCAPE_MARKERS):
            return True
        path_obj = Path(candidate)
        target = path_obj.resolve() if path_obj.is_absolute() else (cwd / path_obj).resolve()
        if idx == 0 and _is_trusted_executable(target):
            continue
        if not (_is_within(target, sandbox_root) or _is_within(target, prompts_dir)):
            return True
    return False


def _match_approval_rule(command: str) -> tuple[str, str] | None:
    rules = (
        (
            PRIVILEGE_RE.search(command),
            "privilege_escalation",
            "Privilege escalation command requires approval",
        ),
        (GIT_PUSH_RE.search(command), "git_push", "Pushing changes to remote requires approval"),
        (
            GIT_DESTRUCTIVE_RE.search(command),
            "destructive_git",
            "Destructive git history/clean command requires approval",
        ),
        (
            REMOTE_SHELL_RE.search(command)
            or (
                HTTP_UPLOAD_RE.search(command)
                and UPLOAD_FLAG_RE.search(command)
                and not _is_loopback_transfer(command)
            ),
            "network_transfer",
            "External network transfer requires approval",
        ),
    )
    for matched, action_type, reason in rules:
        if matched:
            return action_type, reason
    return None


def evaluate_command(
    command: str, cwd: Path, workspace_root: Path, worktree_root: Path | None = None
) -> PolicyDecision:
    tokens = _safe_split(command)
    if _is_catastrophic(command, tokens):
        return PolicyDecision(
            risk_level=RiskLevel.BLOCKED,
            action_type="system_destruction",
            reason="Blocked catastrophic system command",
        )
    approval = _match_approval_rule(command)
    if approval is not None:
        return PolicyDecision(
            risk_level=RiskLevel.REQUIRES_APPROVAL,
            action_type=approval[0],
            reason=approval[1],
        )
    sandbox_root = worktree_root or workspace_root
    prompts_dir = workspace_root / ".harness" / "prompts"
    if _escapes_sandbox(tokens, cwd, sandbox_root, prompts_dir):
        return PolicyDecision(
            risk_level=RiskLevel.REQUIRES_APPROVAL,
            action_type="outside_workspace",
            reason=f"Command accesses path outside active sandbox: {sandbox_root}",
        )
    return PolicyDecision(
        risk_level=RiskLevel.SAFE,
        action_type="workspace_op",
        reason="Allowed inside active workspace sandbox",
    )
