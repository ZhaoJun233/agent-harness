"""Git 异步子进程封装、主仓定位、排除规则注入、快照提交、依赖拓扑与退避删除纯函数。"""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path

from core.env_manifest import is_private_env_path
from core.worktree_env import unlink_pointer_sync
from models.errors import HTTP_CONFLICT, HTTP_INTERNAL_ERROR, ErrorCode, HarnessError

PIPE = asyncio.subprocess.PIPE
REMOVE_MAX_RETRIES = 5
REV_PARSE_LINES = 2
WIN_CREATE_NO_WINDOW = 0x08000000
PROTECTED_PATH_PARTS = frozenset({".harness", "node_modules", ".envrc"})


def _git_env() -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


async def _spawn_git_proc(cwd: Path, cmd: tuple[str, ...]) -> asyncio.subprocess.Process:
    if os.name == "nt":
        return await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(cwd),
            stdout=PIPE,
            stderr=PIPE,
            env=_git_env(),
            creationflags=WIN_CREATE_NO_WINDOW,
        )
    return await asyncio.create_subprocess_exec(
        *cmd, cwd=str(cwd), stdout=PIPE, stderr=PIPE, env=_git_env()
    )


async def run_git(cwd: Path, args: Sequence[str], check: bool = True) -> tuple[int, str, str]:
    cmd = ("git", "-c", "core.quotepath=false", *args)
    try:
        proc = await _spawn_git_proc(cwd, cmd)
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
    top_path, common_dir = Path(top_raw).resolve(), Path(common_raw)
    if top_path.parent.name == "worktrees" and top_path.parent.parent.name == ".harness":
        return top_path.parent.parent.parent
    c_res = common_dir.resolve() if common_dir.is_absolute() else (cwd / common_dir).resolve()
    if c_res.name == ".git" and top_path.is_relative_to(c_res.parent / ".harness"):
        return c_res.parent
    return top_path


async def resolve_git_toplevel(path: Path) -> Path | None:
    code, out, _ = await run_git(path, ("rev-parse", "--show-toplevel", "--git-common-dir"), False)
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    if code != 0 or len(lines) < REV_PARSE_LINES:
        return None
    return await asyncio.to_thread(_resolve_main_root_sync, path, lines[0], lines[1])


async def git_commit_args(cwd: Path) -> tuple[str, ...]:
    c1, n_out, _ = await run_git(cwd, ("config", "user.name"), check=False)
    c2, m_out, _ = await run_git(cwd, ("config", "user.email"), check=False)
    if c1 == 0 and n_out.strip() and c2 == 0 and m_out.strip():
        return ()
    return ("-c", "user.name=Agent Harness", "-c", "user.email=harness@localhost")


def _append_exclude_lines_sync(exclude_file: Path, patterns: Sequence[str]) -> None:
    exclude_file.parent.mkdir(parents=True, exist_ok=True)
    raw = exclude_file.read_bytes() if exclude_file.is_file() else b""
    existing = {line.strip() for line in raw.decode("utf-8", errors="replace").splitlines()}
    missing = [pat for pat in patterns if pat not in existing]
    if missing:
        prefix = b"" if not raw or raw.endswith(b"\n") else b"\n"
        exclude_file.write_bytes(raw + prefix + ("\n".join(missing) + "\n").encode("utf-8"))


async def ensure_harness_excluded(repo_root: Path, extra_patterns: Sequence[str] = ()) -> None:
    code, out, _ = await run_git(repo_root, ("rev-parse", "--git-common-dir"), check=False)
    if code != 0:
        return
    common_dir = Path(out.strip())
    if not common_dir.is_absolute():
        common_dir = repo_root / common_dir
    patterns = ["/.harness/", *(f"/{pat.lstrip('/')}" for pat in extra_patterns if pat)]
    await asyncio.to_thread(_append_exclude_lines_sync, common_dir / "info" / "exclude", patterns)


def _inferred_worktree_info_sync(worktree_path: Path) -> tuple[Path, str] | None:
    resolved = worktree_path.resolve()
    if resolved.parent.name == "worktrees" and resolved.parent.parent.name == ".harness":
        return resolved.parent.parent.parent, f"harness/{resolved.name}"
    return None


def _should_unstage_path(rel_path: str, extra_lower: frozenset[str]) -> bool:
    cleaned = rel_path.replace("\\", "/").strip("/")
    if not cleaned:
        return False
    parts_lower = [part.lower() for part in cleaned.split("/") if part]
    if any(part in PROTECTED_PATH_PARTS for part in parts_lower):
        return True
    cleaned_low = cleaned.lower()
    if any(cleaned_low == item or cleaned_low.startswith(f"{item}/") for item in extra_lower):
        return True
    return is_private_env_path(cleaned)


async def _verify_snapshot_branch(worktree_path: Path, main_root: Path, branch: str) -> str | None:
    sym_c, sym_out, _ = await run_git(worktree_path, ("symbolic-ref", "-q", "HEAD"), check=False)
    old_c, old_out, _ = await run_git(
        worktree_path, ("rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"), check=False
    )
    old_oid = old_out.strip() if old_c == 0 and old_out.strip() else None
    cur_ref, exp_ref = sym_out.strip(), f"refs/heads/{branch}"
    if sym_c != 0 or cur_ref == exp_ref:
        return old_oid
    main_c, main_out, _ = await run_git(main_root, ("symbolic-ref", "-q", "HEAD"), check=False)
    if main_c == 0 and main_out.strip() == cur_ref:
        raise HarnessError(ErrorCode.CONFLICT, f"Refusing snapshot on '{cur_ref}'", HTTP_CONFLICT)
    if old_oid is not None and not await is_commit_ancestor(worktree_path, exp_ref, cur_ref):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Refusing snapshot on unmanaged branch '{cur_ref}'", HTTP_CONFLICT
        )
    return old_oid


async def _unstage_excluded(worktree_path: Path, excluded_paths: Sequence[str]) -> None:
    extra_lower = frozenset(p.replace("\\", "/").strip("/").lower() for p in excluded_paths if p)
    _, staged_raw, _ = await run_git(worktree_path, ("ls-files", "-z"), check=False)
    unstage = sorted(
        rel for rel in staged_raw.split("\0") if rel and _should_unstage_path(rel, extra_lower)
    )
    if not unstage:
        return
    hc, _, _ = await run_git(worktree_path, ("rev-parse", "--verify", "--quiet", "HEAD"), False)
    cmd = (
        ("reset", "-q", "HEAD", "--", *unstage)
        if hc == 0
        else ("rm", "--cached", "-f", "--ignore-unmatch", "--", *unstage)
    )
    await run_git(worktree_path, cmd)


async def create_snapshot_commit(
    worktree_path: Path, message: str, excluded_paths: Sequence[str] = ()
) -> str:
    wt_info = await asyncio.to_thread(_inferred_worktree_info_sync, worktree_path)
    old_oid = await _verify_snapshot_branch(worktree_path, *wt_info) if wt_info else None
    await run_git(worktree_path, ("add", "-A"))
    await _unstage_excluded(worktree_path, excluded_paths)
    diff_code, _, _ = await run_git(worktree_path, ("diff", "--cached", "--quiet"), check=False)
    if diff_code != 0:
        identity = await git_commit_args(worktree_path)
        await run_git(worktree_path, (*identity, "commit", "-m", message))
    _, head_out, _ = await run_git(worktree_path, ("rev-parse", "HEAD"))
    head_sha = head_out.strip()
    if wt_info is not None:
        branch = wt_info[1]
        sym_c, sym_out, _ = await run_git(worktree_path, ("symbolic-ref", "-q", "HEAD"), False)
        if sym_c != 0 or sym_out.strip() != f"refs/heads/{branch}":
            u_args = (
                ("update-ref", f"refs/heads/{branch}", head_sha, old_oid)
                if old_oid
                else ("update-ref", f"refs/heads/{branch}", head_sha)
            )
            await run_git(worktree_path, u_args)
    return head_sha


async def is_branch_merged_into_head(repo_root: Path, branch: str) -> bool:
    ref_code, _, _ = await run_git(
        repo_root, ("rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"), check=False
    )
    return True if ref_code != 0 else await is_commit_ancestor(repo_root, branch, "HEAD")


async def is_commit_ancestor(repo_root: Path, ancestor: str, descendant: str) -> bool:
    code, _, _ = await run_git(
        repo_root, ("merge-base", "--is-ancestor", ancestor, descendant), check=False
    )
    return code == 0


async def resolve_dependency_base(
    repo_root: Path, parent_worktree_ids: Sequence[str | None]
) -> str | None:
    from core.worktree_guards import resolve_dependency_base as _resolve_dep_base

    return await _resolve_dep_base(repo_root, parent_worktree_ids)


def _on_rm_error(func: object, path: str, exc: BaseException) -> None:
    if isinstance(exc, FileNotFoundError) or unlink_pointer_sync(path):
        return
    os.chmod(path, stat.S_IRWXU)
    if callable(func):
        func(path)


def remove_dir_once_sync(target: Path) -> None:
    if not os.path.lexists(target) or unlink_pointer_sync(target):
        return
    shutil.rmtree(target, onexc=_on_rm_error)


async def force_remove_dir(target: Path) -> None:
    for attempt in range(REMOVE_MAX_RETRIES):
        try:
            await asyncio.to_thread(remove_dir_once_sync, target)
            return
        except OSError:
            if attempt + 1 == REMOVE_MAX_RETRIES:
                raise
            await asyncio.sleep(0.08 * (attempt + 1))
