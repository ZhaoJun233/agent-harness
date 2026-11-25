"""Git 异步子进程封装、主仓定位、排除规则注入、快照提交、依赖拓扑与退避删除纯函数。"""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
from collections.abc import Sequence
from pathlib import Path

from core.worktree_env import is_private_env_name, unlink_pointer_sync
from models.errors import HTTP_CONFLICT, HTTP_INTERNAL_ERROR, ErrorCode, HarnessError

PIPE = asyncio.subprocess.PIPE
REMOVE_MAX_RETRIES = 5
REV_PARSE_LINES = 2


def _git_env() -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


async def run_git(cwd: Path, args: Sequence[str], check: bool = True) -> tuple[int, str, str]:
    cmd = ("git", "-c", "core.quotepath=false", *args)
    proc = await asyncio.create_subprocess_exec(
        *cmd, cwd=str(cwd), stdout=PIPE, stderr=PIPE, env=_git_env()
    )
    out_bytes, err_bytes = await proc.communicate()
    code = proc.returncode if proc.returncode is not None else 1
    stdout = out_bytes.decode("utf-8", errors="replace")
    stderr = err_bytes.decode("utf-8", errors="replace")
    if check and code != 0:
        detail = stderr.strip() or stdout.strip() or f"git {' '.join(args)} failed"
        raise HarnessError(ErrorCode.GIT_ERROR, detail, HTTP_INTERNAL_ERROR)
    return code, stdout, stderr


def _resolve_main_root_sync(cwd: Path, top_raw: str, common_raw: str) -> Path:
    top_path = Path(top_raw).resolve()
    common_dir = Path(common_raw)
    common_resolved = (
        common_dir.resolve() if common_dir.is_absolute() else (cwd / common_dir).resolve()
    )
    if common_resolved.name == ".git" and top_path.is_relative_to(
        common_resolved.parent / ".harness"
    ):
        return common_resolved.parent
    return top_path


async def resolve_git_toplevel(path: Path) -> Path | None:
    code, out, _ = await run_git(
        path, ("rev-parse", "--show-toplevel", "--git-common-dir"), check=False
    )
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    if code != 0 or len(lines) < REV_PARSE_LINES:
        return None
    return await asyncio.to_thread(_resolve_main_root_sync, path, lines[0], lines[1])


async def git_commit_args(cwd: Path) -> tuple[str, ...]:
    code_name, name_out, _ = await run_git(cwd, ("config", "user.name"), check=False)
    code_mail, mail_out, _ = await run_git(cwd, ("config", "user.email"), check=False)
    if code_name == 0 and name_out.strip() and code_mail == 0 and mail_out.strip():
        return ()
    return ("-c", "user.name=Agent Harness", "-c", "user.email=harness@localhost")


def _append_exclude_lines_sync(exclude_file: Path, patterns: Sequence[str]) -> None:
    exclude_file.parent.mkdir(parents=True, exist_ok=True)
    existing = exclude_file.read_text(encoding="utf-8") if exclude_file.is_file() else ""
    existing_lines = {line.strip() for line in existing.splitlines()}
    missing = [pat for pat in patterns if pat not in existing_lines]
    if not missing:
        return
    prefix = "" if not existing or existing.endswith("\n") else "\n"
    exclude_file.write_text(existing + prefix + "\n".join(missing) + "\n", encoding="utf-8")


async def ensure_harness_excluded(repo_root: Path, extra_patterns: Sequence[str] = ()) -> None:
    code, out, _ = await run_git(repo_root, ("rev-parse", "--git-common-dir"), check=False)
    if code != 0:
        return
    common_dir = Path(out.strip())
    if not common_dir.is_absolute():
        common_dir = repo_root / common_dir
    patterns = ["/.harness/", *(f"/{pat.lstrip('/')}" for pat in extra_patterns if pat)]
    await asyncio.to_thread(_append_exclude_lines_sync, common_dir / "info" / "exclude", patterns)


def _scan_private_root_envs_sync(worktree_path: Path) -> list[str]:
    if not worktree_path.is_dir():
        return []
    with os.scandir(worktree_path) as it:
        return sorted(entry.name for entry in it if is_private_env_name(entry.name))


async def create_snapshot_commit(
    worktree_path: Path, message: str, excluded_paths: Sequence[str] = ()
) -> str:
    private_envs = await asyncio.to_thread(_scan_private_root_envs_sync, worktree_path)
    all_excluded = tuple(dict.fromkeys([*excluded_paths, *private_envs]))
    await run_git(worktree_path, ("add", "-A"))
    if all_excluded:
        await run_git(worktree_path, ("reset", "-q", "HEAD", "--", *all_excluded), check=False)
    diff_code, _, _ = await run_git(worktree_path, ("diff", "--cached", "--quiet"), check=False)
    if diff_code != 0:
        identity = await git_commit_args(worktree_path)
        await run_git(worktree_path, (*identity, "commit", "-m", message))
    _, head_out, _ = await run_git(worktree_path, ("rev-parse", "HEAD"))
    return head_out.strip()


async def _is_ancestor(repo_root: Path, ancestor: str, descendant: str) -> bool:
    code, _, _ = await run_git(
        repo_root, ("merge-base", "--is-ancestor", ancestor, descendant), check=False
    )
    return code == 0


async def _collect_required_refs(
    repo_root: Path, parent_worktree_ids: Sequence[str | None]
) -> list[str]:
    refs: list[str] = []
    for wt_id in dict.fromkeys(parent_worktree_ids):
        if not wt_id:
            refs.append("HEAD")
            continue
        branch = f"harness/{wt_id}"
        code, _, _ = await run_git(
            repo_root, ("rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"), check=False
        )
        refs.append(branch if code == 0 else "HEAD")
    return list(dict.fromkeys(refs))


async def resolve_dependency_base(
    repo_root: Path, parent_worktree_ids: Sequence[str | None]
) -> str | None:
    required_refs = await _collect_required_refs(repo_root, parent_worktree_ids)
    if not required_refs or all([await _is_ancestor(repo_root, r, "HEAD") for r in required_refs]):
        return None
    for candidate in required_refs:
        if candidate != "HEAD" and all(
            [await _is_ancestor(repo_root, r, candidate) for r in required_refs]
        ):
            return candidate
    raise HarnessError(
        ErrorCode.CONFLICT,
        f"Incompatible unmerged parent branches: {', '.join(required_refs)}",
        HTTP_CONFLICT,
    )


def _on_rm_error(func: object, path: str, exc: BaseException) -> None:
    if isinstance(exc, FileNotFoundError) or unlink_pointer_sync(path):
        return
    os.chmod(path, stat.S_IRWXU)
    if callable(func):
        func(path)


def _rmtree_sync(target: Path) -> None:
    if not os.path.lexists(target) or unlink_pointer_sync(target):
        return
    shutil.rmtree(target, onexc=_on_rm_error)


async def force_remove_dir(target: Path) -> None:
    for attempt in range(REMOVE_MAX_RETRIES):
        try:
            await asyncio.to_thread(_rmtree_sync, target)
            return
        except OSError:
            if attempt + 1 == REMOVE_MAX_RETRIES:
                raise
            await asyncio.sleep(0.08 * (attempt + 1))
