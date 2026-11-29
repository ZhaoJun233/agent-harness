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

from core.local_endpoint import DEFAULT_PORT
from core.policy_helpers import (
    ENV_ESCAPE_MARKERS,
    UPLOAD_FLAG_RE,
    WIN_DRIVE_REL_RE,
    extract_candidate_path,
    is_strict_loopback_upload,
    match_git_danger,
)
from core.policy_parsers import (
    analyze_command_segments,
    strip_leading_env_assignments,
    strip_token_quotes,
)
from models.schemas import RiskLevel

FORK_BOMB_RE = re.compile(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:")
BLOCKED_CMD_RE = re.compile(
    r"^(?:mkfs(?:\.\w+)?|diskpart|fdisk|shutdown|reboot|poweroff|halt|bcdedit)(?:\.exe)?$",
    re.IGNORECASE,
)
FORMAT_DRIVE_RE = re.compile(r"^format(?:\.com)?\s+[a-zA-Z]:", re.IGNORECASE)
DD_DEVICE_RE = re.compile(r"\bdd\b.*\bof=[\"']?/dev/", re.IGNORECASE)
RM_RECURSIVE_RE = re.compile(
    r"(?:^|\s)(?:-[a-zA-Z]*[rR][a-zA-Z]*|-recurse|--recursive|/s)(?:\s|$)",
    re.IGNORECASE,
)
ROOT_DANGER_TARGETS = frozenset(
    {"/", "/*", "~", "~/", "$HOME", "${HOME}", "%SYSTEMROOT%", "%WINDIR%"}
)
SLASH_ROOT_RE = re.compile(r"^/+\*?$")
WIN_ROOT_RE = re.compile(r"^[a-zA-Z]:[/\\]?\*?$")
PWSH_ENCODED_RE = re.compile(
    r"^-(?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)$",
    re.IGNORECASE,
)
PWSH_EXEC_CMDS_RE = re.compile(r"^(?:iex|invoke-expression|start-process|saps)$", re.IGNORECASE)
PRIVILEGE_RE = re.compile(r"^(?:sudo|su|runas|doas)(?:\.exe)?$", re.IGNORECASE)
REMOTE_SHELL_RE = re.compile(r"^(?:scp|sftp|ssh|rsync)(?:\.exe)?$", re.IGNORECASE)
HTTP_UPLOAD_RE = re.compile(
    r"^(?:curl|wget|invoke-restmethod|invoke-webrequest|irm|iwr)(?:\.exe)?$", re.IGNORECASE
)
WIN_ABS_DRIVE_RE = re.compile(r"^[a-zA-Z]:[/\\]")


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


def _is_rm_root_danger(tokens: Sequence[str], segment: str) -> bool:
    if not tokens:
        return False
    cmd_name = Path(strip_token_quotes(tokens[0])).name.lower()
    rm_cmds = {"rm", "rm.exe", "rmdir", "rd", "remove-item", "ri", "del", "erase"}
    if cmd_name not in rm_cmds:
        return False
    cmd_text = " ".join(strip_token_quotes(t) for t in tokens)
    if cmd_name not in {"rmdir", "rd"} and not (
        RM_RECURSIVE_RE.search(segment) or RM_RECURSIVE_RE.search(cmd_text)
    ):
        return False
    for raw_tok in tokens[1:]:
        tok = strip_token_quotes(raw_tok)
        if not tok or tok.startswith("-"):
            continue
        norm = tok.rstrip("/") if len(tok) > 1 else tok
        if (
            tok.upper() in ROOT_DANGER_TARGETS
            or norm.upper() in ROOT_DANGER_TARGETS
            or SLASH_ROOT_RE.match(tok)
            or WIN_ROOT_RE.match(tok)
        ):
            return True
    return False


def _is_catastrophic(segment: str, tokens: Sequence[str]) -> bool:
    cmd_tokens = strip_leading_env_assignments(tokens)
    cmd_text = " ".join(strip_token_quotes(t) for t in cmd_tokens)
    if (
        FORK_BOMB_RE.search(segment)
        or FORMAT_DRIVE_RE.search(segment)
        or FORMAT_DRIVE_RE.search(cmd_text)
        or DD_DEVICE_RE.search(segment)
    ):
        return True
    if cmd_tokens and BLOCKED_CMD_RE.match(Path(strip_token_quotes(cmd_tokens[0])).name):
        return True
    return _is_rm_root_danger(cmd_tokens, segment)


def _is_within(path: Path, root: Path) -> bool:
    try:
        return path.resolve().is_relative_to(root.resolve())
    except (OSError, ValueError, RuntimeError):
        return False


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
        candidate = extract_candidate_path(raw_tok)
        if candidate is None:
            continue
        if candidate.startswith(("~", "\\")) or any(
            m in candidate.upper() for m in ENV_ESCAPE_MARKERS
        ):
            return True
        if WIN_DRIVE_REL_RE.match(candidate) and not WIN_ABS_DRIVE_RE.match(candidate):
            return True
        path_obj = Path(candidate)
        try:
            target = path_obj.resolve() if path_obj.is_absolute() else (cwd / path_obj).resolve()
        except (OSError, ValueError, RuntimeError):
            return True
        if idx == 0 and _is_trusted_executable(target):
            continue
        if not (_is_within(target, sandbox_root) or _is_within(target, prompts_dir)):
            return True
    return False


def _match_approval_rule(
    segment: str, tokens: Sequence[str], api_port: int
) -> tuple[str, str] | None:
    cmd_tokens = strip_leading_env_assignments(tokens)
    head = Path(strip_token_quotes(cmd_tokens[0])).name if cmd_tokens else ""
    if PRIVILEGE_RE.match(head):
        return "privilege_escalation", "Privilege escalation command requires approval"
    if PWSH_EXEC_CMDS_RE.match(head):
        return "shell_execution", "Dynamic PowerShell or process execution requires approval"
    if head.lower().removesuffix(".exe") in {"pwsh", "powershell"} and any(
        PWSH_ENCODED_RE.match(strip_token_quotes(t)) for t in cmd_tokens[1:]
    ):
        return "encoded_command", "Encoded PowerShell command requires approval"
    git_hit = match_git_danger(cmd_tokens)
    if git_hit is not None:
        return git_hit
    cmd_text = " ".join(strip_token_quotes(t) for t in cmd_tokens)
    if REMOTE_SHELL_RE.match(head) or (
        HTTP_UPLOAD_RE.match(head)
        and (UPLOAD_FLAG_RE.search(segment) or UPLOAD_FLAG_RE.search(cmd_text))
        and not is_strict_loopback_upload(cmd_tokens, api_port)
    ):
        return "network_transfer", "External network transfer requires approval"
    return None


def evaluate_command(
    command: str,
    cwd: Path,
    workspace_root: Path,
    worktree_root: Path | None = None,
    api_port: int = DEFAULT_PORT,
) -> PolicyDecision:
    analysis = analyze_command_segments(command)
    segments = analysis.segments or (command,)
    parsed = [(seg, _safe_split(seg)) for seg in segments]
    for seg, tokens in parsed:
        if _is_catastrophic(seg, tokens):
            return PolicyDecision(
                risk_level=RiskLevel.BLOCKED,
                action_type="system_destruction",
                reason="Blocked catastrophic system command",
            )
    for seg, tokens in parsed:
        approval = _match_approval_rule(seg, tokens, api_port)
        if approval is not None:
            return PolicyDecision(
                risk_level=RiskLevel.REQUIRES_APPROVAL,
                action_type=approval[0],
                reason=approval[1],
            )
    if analysis.fail_closed_reason is not None:
        return PolicyDecision(
            risk_level=RiskLevel.REQUIRES_APPROVAL,
            action_type="unparseable_command",
            reason=f"Command requires approval ({analysis.fail_closed_reason})",
        )
    sandbox_root = worktree_root or workspace_root
    prompts_dir = workspace_root / ".harness" / "prompts"
    for _, tokens in parsed:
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
