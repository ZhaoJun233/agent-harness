"""本机 CLI 工具绿灯体检、多行 Prompt 外置落盘与 Hook 环境构造纯函数。"""

from __future__ import annotations

import asyncio
import os
import re
import shlex
import shutil
from collections.abc import Sequence
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.local_endpoint import DEFAULT_PORT, hook_url
from models.errors import ErrorCode, HarnessError
from models.schemas import SAFE_ID_PATTERN, CliPresetId, CliPresetStatus

SAFE_TASK_ID_RE = re.compile(SAFE_ID_PATTERN)
DEFAULT_CLIENT_HEADER = "cli-hook"
SHELL_CANDIDATES_NT = ("pwsh", "powershell", "cmd.exe")
SHELL_CANDIDATES_POSIX = ("bash", "zsh", "sh")


class PromptOptions(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    task_id: str | None = None
    prompt_file: Path | None = None
    custom_cmd: str | None = None
    workspace_id: str | None = None


class LaunchSpec(BaseModel):
    model_config = ConfigDict(frozen=True)

    argv: tuple[str, ...]
    env: dict[str, str]
    display_cmd: str


def _clean_probe_env() -> dict[str, str]:
    env = os.environ.copy()
    env.pop("CLAUDECODE", None)
    return env


def _probe_shell_executable(path_var: str | None) -> tuple[str, str | None]:
    if os.name == "nt":
        for name in SHELL_CANDIDATES_NT:
            hit = shutil.which(name, path=path_var)
            if hit:
                return name, hit
        return "cmd.exe", shutil.which("cmd.exe", path=path_var)
    env_shell = os.environ.get("SHELL")
    if env_shell:
        hit = shutil.which(env_shell, path=path_var)
        if hit:
            return Path(env_shell).name, hit
    for name in SHELL_CANDIDATES_POSIX:
        hit = shutil.which(name, path=path_var)
        if hit:
            return name, hit
    return "sh", None


def list_cli_presets() -> list[CliPresetStatus]:
    path_var = _clean_probe_env().get("PATH")
    shell_name, shell_path = _probe_shell_executable(path_var)
    cli_defs = (
        (CliPresetId.CLAUDE, "Claude Code", "claude"),
        (CliPresetId.CODEX, "OpenAI Codex", "codex"),
        (CliPresetId.GEMINI, "Gemini CLI", "gemini"),
    )
    items = [
        CliPresetStatus(
            preset_id=pid,
            label=label,
            executable=exe,
            available=(resolved := shutil.which(exe, path=path_var)) is not None,
            resolved_path=resolved,
        )
        for pid, label, exe in cli_defs
    ]
    items.extend(
        [
            CliPresetStatus(
                preset_id=CliPresetId.SHELL,
                label="Interactive Shell",
                executable=shell_name,
                available=shell_path is not None,
                resolved_path=shell_path,
            ),
            CliPresetStatus(
                preset_id=CliPresetId.CUSTOM,
                label="Custom Command",
                executable="custom",
                available=True,
                resolved_path=None,
            ),
        ]
    )
    return items


def _write_prompt_sync(prompt_path: Path, content: str) -> None:
    prompt_path.parent.mkdir(parents=True, exist_ok=True)
    prompt_path.write_text(content, encoding="utf-8")


async def write_task_prompt(
    repo_root: Path, task_id: str, prompt: str, error_feedback: str | None = None
) -> Path:
    if not SAFE_TASK_ID_RE.fullmatch(task_id):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid task_id: '{task_id}'")
    prompt_path = repo_root / ".harness" / "prompts" / f"{task_id}.md"
    sections = [prompt.strip()]
    if error_feedback and error_feedback.strip():
        sections.append(
            "## Verification Failure Feedback (Auto-Fix Round)\n"
            f"```text\n{error_feedback.strip()}\n```"
        )
    content = "\n\n".join(sections) + "\n"
    await asyncio.to_thread(_write_prompt_sync, prompt_path, content)
    return prompt_path


def _split_win_custom_argv(custom_cmd: str) -> list[str]:
    tokens: list[str] = []
    buf: list[str] = []
    in_double = False
    has_token = False
    idx = 0
    raw = custom_cmd.strip()
    while idx < len(raw):
        ch = raw[idx]
        if ch == "\\" and idx + 1 < len(raw) and raw[idx + 1] == '"':
            buf.append('"')
            has_token = True
            idx += 2
            continue
        if ch == '"':
            in_double = not in_double
            has_token = True
            idx += 1
            continue
        if not in_double and ch.isspace():
            if has_token or buf:
                tokens.append("".join(buf))
                buf.clear()
                has_token = False
            idx += 1
            continue
        buf.append(ch)
        has_token = True
        idx += 1
    if in_double:
        raise ValueError("No closing quotation")
    if has_token or buf:
        tokens.append("".join(buf))
    return tokens


def sanitize_win_batch_argv(cmd_list: Sequence[str]) -> list[str]:
    if not cmd_list or Path(cmd_list[0]).suffix.lower() not in {".cmd", ".bat"}:
        return [str(part) for part in cmd_list]
    out = [str(cmd_list[0])]
    for raw_arg in cmd_list[1:]:
        arg = str(raw_arg)
        if "\r" in arg or "\n" in arg or "\x00" in arg:
            raise ValueError("Invalid control character in batch wrapper argument")
        if any(ch.isspace() for ch in arg):
            out.append(arg.replace('"', "").replace("%", ""))
        else:
            out.append("".join(f"^{ch}" if ch in "^&|<>()!%" else ch for ch in arg))
    return out


def _resolve_custom_argv(custom_cmd: str) -> tuple[str, ...]:
    try:
        parts = (
            _split_win_custom_argv(custom_cmd)
            if os.name == "nt"
            else shlex.split(custom_cmd.strip(), posix=True)
        )
    except ValueError as exc:
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR, f"Invalid custom_cmd quoting: {exc}"
        ) from exc
    if not parts:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "custom_cmd must not be blank")
    head = shutil.which(parts[0]) or parts[0]
    return (head, *parts[1:])


def _resolve_shell_argv(opts: PromptOptions) -> tuple[str, ...]:
    if opts.prompt_file is not None:
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR,
            "Interactive 'shell' preset cannot execute queued task prompts; "
            "use an AI CLI preset or custom command",
        )
    _, shell_path = _probe_shell_executable(_clean_probe_env().get("PATH"))
    return (shell_path or ("cmd.exe" if os.name == "nt" else "/bin/sh"),)


def _resolve_preset_argv(preset_id: CliPresetId, opts: PromptOptions) -> tuple[str, ...]:
    if preset_id == CliPresetId.CUSTOM:
        if not opts.custom_cmd or not opts.custom_cmd.strip():
            raise HarnessError(ErrorCode.VALIDATION_ERROR, "custom_cmd is required")
        return _resolve_custom_argv(opts.custom_cmd)
    if preset_id == CliPresetId.SHELL:
        return _resolve_shell_argv(opts)
    binary = preset_id.value
    resolved = shutil.which(binary, path=_clean_probe_env().get("PATH"))
    if resolved is None:
        raise HarnessError(ErrorCode.VALIDATION_ERROR, f"CLI preset '{binary}' is not installed")
    if opts.prompt_file is None:
        return (resolved,)
    instruction = f"Read and complete the task in {opts.prompt_file.as_posix()}"
    return (
        (resolved, "exec", instruction)
        if preset_id == CliPresetId.CODEX
        else (resolved, "-p", instruction)
    )


def _set_opt_env(env: dict[str, str], key: str, value: str | None) -> None:
    if value is not None:
        env[key] = value
    else:
        env.pop(key, None)


def build_launch_spec(
    preset_id: CliPresetId,
    agent_id: str,
    options: PromptOptions | None = None,
    api_port: int = DEFAULT_PORT,
) -> LaunchSpec:
    opts = options or PromptOptions()
    argv = _resolve_preset_argv(preset_id, opts)
    env = _clean_probe_env()
    env["HARNESS_API_URL"] = hook_url(api_port)
    env["HARNESS_CLIENT_HEADER"] = DEFAULT_CLIENT_HEADER
    env["HARNESS_AGENT_ID"] = agent_id
    _set_opt_env(env, "HARNESS_WORKSPACE_ID", opts.workspace_id)
    _set_opt_env(env, "HARNESS_TASK_ID", opts.task_id)
    _set_opt_env(env, "HARNESS_PROMPT_FILE", str(opts.prompt_file) if opts.prompt_file else None)
    return LaunchSpec(argv=argv, env=env, display_cmd=" ".join(argv))
