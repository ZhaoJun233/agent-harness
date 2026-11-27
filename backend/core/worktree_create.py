"""Worktree 创建前置核验与受管残留同名分支回收纯协程。"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path

from core.env_manifest import read_teardown_oid, record_teardown_oid
from core.git_ops import force_remove_dir
from core.worktree_env import remove_env_manifest, ungraft_worktree_env
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError

GitRunner = Callable[[Path, Sequence[str], bool], Awaitable[tuple[int, str, str]]]


def lexical_norm_path(path: str | Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def has_redirected_worktree_segment_sync(repo_base: Path, worktree_id: str) -> bool:
    wt_path = repo_base / ".harness" / "worktrees" / worktree_id
    segs = (repo_base / ".harness", wt_path.parent, wt_path, wt_path / ".git")
    return any(os.path.lexists(p) and (os.path.islink(p) or os.path.isjunction(p)) for p in segs)


def _read_first_line_sync(file_path: Path) -> str | None:
    if os.path.islink(file_path) or os.path.isjunction(file_path) or not file_path.is_file():
        return None
    try:
        lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
        return lines[0].strip() if lines else None
    except OSError:
        return None


def has_valid_linked_gitfile_sync(expected_wt: Path, common_git_dir: Path) -> bool:
    git_entry = expected_wt / ".git"
    first_line = _read_first_line_sync(git_entry)
    raw_target = (
        first_line.removeprefix("gitdir:").strip()
        if first_line and first_line.startswith("gitdir:")
        else ""
    )
    if not raw_target:
        return False
    try:
        linked_gitdir = (expected_wt / raw_target).resolve()
        common_resolved = common_git_dir.resolve()
    except OSError:
        return False
    valid_dir = (
        not os.path.islink(linked_gitdir)
        and not os.path.isjunction(linked_gitdir)
        and linked_gitdir.is_dir()
        and lexical_norm_path(linked_gitdir.parent)
        == lexical_norm_path(common_resolved / "worktrees")
    )
    back_raw = _read_first_line_sync(linked_gitdir / "gitdir") if valid_dir else None
    if not back_raw:
        return False
    back_path = Path(back_raw) if Path(back_raw).is_absolute() else (linked_gitdir / back_raw)
    return lexical_norm_path(back_path) == lexical_norm_path(git_entry)


async def prepare_worktree_create(
    repo_base: Path, worktree_id: str, base_ref: str | None, run_git_fn: GitRunner
) -> str:
    wt_path = repo_base / ".harness" / "worktrees" / worktree_id
    if await asyncio.to_thread(has_redirected_worktree_segment_sync, repo_base, worktree_id):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Worktree path '{wt_path}' contains a redirect", HTTP_CONFLICT
        )
    if await asyncio.to_thread(os.path.lexists, wt_path):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Worktree already exists: {worktree_id}", HTTP_CONFLICT
        )
    target_ref = base_ref or "HEAD"
    ref_code, sha_out, _ = await run_git_fn(
        repo_base, ("rev-parse", "--quiet", "--verify", target_ref), False
    )
    if ref_code != 0 or not sha_out.strip():
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR,
            f"Cannot resolve base commit '{target_ref}'; ensure repository has commits",
        )
    base_commit = sha_out.strip()
    await asyncio.to_thread(wt_path.parent.mkdir, parents=True, exist_ok=True)
    expected_ref = f"refs/heads/harness/{worktree_id}"
    br_code, br_out, _ = await run_git_fn(
        repo_base, ("rev-parse", "--verify", "--quiet", expected_ref), False
    )
    if br_code != 0:
        await run_git_fn(repo_base, ("worktree", "prune"), False)
        return base_commit
    from core.worktree_ownership import inspect_worktree_registration

    actual_oid = br_out.strip()
    reg = await inspect_worktree_registration(repo_base, wt_path, expected_ref)
    _, td_oid = await read_teardown_oid(repo_base, worktree_id)
    git_owned = reg.porcelain_ok and reg.is_registered and reg.reg_ref == expected_ref
    if reg.ref_elsewhere or not (git_owned or (bool(td_oid) and td_oid == actual_oid)):
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Git branch 'harness/{worktree_id}' already exists and is not managed by Harness",
            HTTP_CONFLICT,
        )
    await record_teardown_oid(repo_base, worktree_id, actual_oid)
    await run_git_fn(repo_base, ("worktree", "prune"), False)
    del_code, _, del_err = await run_git_fn(
        repo_base, ("branch", "-D", f"harness/{worktree_id}"), False
    )
    chk_code, _, _ = await run_git_fn(
        repo_base, ("show-ref", "--verify", "--quiet", expected_ref), False
    )
    if del_code != 0 or chk_code == 0:
        detail = del_err.strip() or f"Failed to delete branch 'harness/{worktree_id}'"
        raise HarnessError(ErrorCode.CONFLICT, detail, HTTP_CONFLICT)
    await remove_env_manifest(repo_base, worktree_id)
    return base_commit


async def rollback_failed_create(
    repo_root: Path, worktree_id: str, wt_path: Path, branch_created: bool, run_git_fn: GitRunner
) -> None:
    await ungraft_worktree_env(repo_root, worktree_id, wt_path, remove_manifest=True)
    await run_git_fn(repo_root, ("worktree", "remove", "--force", str(wt_path)), False)
    await force_remove_dir(wt_path)
    await run_git_fn(repo_root, ("worktree", "prune"), False)
    if branch_created:
        await run_git_fn(repo_root, ("branch", "-D", f"harness/{worktree_id}"), False)
