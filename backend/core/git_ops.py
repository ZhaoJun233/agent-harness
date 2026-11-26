"""Git 异步子进程封装、主仓定位、排除规则注入、快照提交、依赖拓扑与退避删除纯函数。"""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path

from core.worktree_env import is_private_env_name, unlink_pointer_sync
from models.errors import HTTP_CONFLICT, HTTP_INTERNAL_ERROR, ErrorCode, HarnessError

PIPE = asyncio.subprocess.PIPE
REMOVE_MAX_RETRIES = 5
REV_PARSE_LINES = 2
WIN_CREATE_NO_WINDOW = 0x08000000


def _git_env() -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


async def run_git(cwd: Path, args: Sequence[str], check: bool = True) -> tuple[int, str, str]:
    cmd = ("git", "-c", "core.quotepath=false", *args)
    try:
        if os.name == "nt":
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                cwd=str(cwd),
                stdout=PIPE,
                stderr=PIPE,
                env=_git_env(),
                creationflags=WIN_CREATE_NO_WINDOW,
            )
        else:
            proc = await asyncio.create_subprocess_exec(
                *cmd, cwd=str(cwd), stdout=PIPE, stderr=PIPE, env=_git_env()
            )
    except OSError as exc:
        if check:
            raise HarnessError(ErrorCode.GIT_ERROR, str(exc), HTTP_INTERNAL_ERROR) from exc
        return 1, "", str(exc)
    try:
        out_bytes, err_bytes = await proc.communicate()
    except BaseException:
        with suppress(ProcessLookupError):
            proc.kill()
        await asyncio.shield(proc.wait())
        raise
    code = proc.returncode if proc.returncode is not None else 1
    stdout = out_bytes.decode("utf-8", errors="replace")
    stderr = err_bytes.decode("utf-8", errors="replace")
    if check and code != 0:
        detail = stderr.strip() or stdout.strip() or f"git {' '.join(args)} failed"
        raise HarnessError(ErrorCode.GIT_ERROR, detail, HTTP_INTERNAL_ERROR)
    return code, stdout, stderr


def _resolve_main_root_sync(cwd: Path, top_raw: str, common_raw: str) -> Path:
    top_path = Path(top_raw).resolve()
    if top_path.parent.name == "worktrees" and top_path.parent.parent.name == ".harness":
        return top_path.parent.parent.parent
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
    raw = exclude_file.read_bytes() if exclude_file.is_file() else b""
    existing_lines = {line.strip() for line in raw.decode("utf-8", errors="replace").splitlines()}
    missing = [pat for pat in patterns if pat not in existing_lines]
    if not missing:
        return
    prefix = b"" if not raw or raw.endswith(b"\n") else b"\n"
    suffix = ("\n".join(missing) + "\n").encode("utf-8")
    exclude_file.write_bytes(raw + prefix + suffix)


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


def _inferred_worktree_branch_sync(worktree_path: Path) -> str | None:
    resolved = worktree_path.resolve()
    if resolved.parent.name == "worktrees" and resolved.parent.parent.name == ".harness":
        return f"harness/{resolved.name}"
    return None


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
    head_sha = head_out.strip()
    branch = await asyncio.to_thread(_inferred_worktree_branch_sync, worktree_path)
    if branch:
        sym_code, sym_out, _ = await run_git(
            worktree_path, ("symbolic-ref", "-q", "HEAD"), check=False
        )
        if sym_code != 0 or sym_out.strip() != f"refs/heads/{branch}":
            await run_git(worktree_path, ("update-ref", f"refs/heads/{branch}", head_sha))
    return head_sha


async def is_branch_merged_into_head(repo_root: Path, branch: str) -> bool:
    ref_code, _, _ = await run_git(
        repo_root, ("rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"), check=False
    )
    if ref_code != 0:
        return True
    return await _is_ancestor(repo_root, branch, "HEAD")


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
