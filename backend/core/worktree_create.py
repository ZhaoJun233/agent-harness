"""Worktree 创建前置核验与受管残留同名分支回收纯协程。"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable, Coroutine, Sequence
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from core.env_manifest import read_teardown_oid, record_teardown_oid
from core.git_ops import force_remove_dir, run_git
from core.worktree_env import remove_env_manifest, ungraft_worktree_env
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError

GitRunner = Callable[[Path, Sequence[str], bool], Awaitable[tuple[int, str, str]]]


class RefQueryResult(BaseModel):
    model_config = ConfigDict(frozen=True)
    state: Literal["present", "absent", "error"]
    oid: str | None = None
    detail: str = ""


async def common_git_dir(repo_base: Path, run_git_fn: GitRunner = run_git) -> Path | None:
    code, out, err = await run_git_fn(repo_base, ("rev-parse", "--git-common-dir"), False)
    if code != 0 or err.strip() or not out.strip():
        return None
    raw = Path(out.strip())
    return raw if raw.is_absolute() else (repo_base / raw)


async def query_ref_state(
    repo_base: Path, ref_name: str, run_git_fn: GitRunner = run_git
) -> RefQueryResult:
    code, out, err = await run_git_fn(
        repo_base, ("for-each-ref", "--format=%(objectname)", ref_name), False
    )
    if code != 0 or err.strip():
        return RefQueryResult(state="error", detail=err.strip() or f"Failed to query {ref_name}")
    if out.strip():
        return RefQueryResult(state="present", oid=out.strip())
    common_dir = await common_git_dir(repo_base, run_git_fn)
    if common_dir is None:
        return RefQueryResult(state="error", detail="Unable to resolve git common dir")
    if await asyncio.to_thread(os.path.lexists, common_dir / ref_name):
        return RefQueryResult(state="error", detail=f"Corrupt loose ref: {ref_name}")
    return RefQueryResult(state="absent")


async def await_uninterruptible[T](coro: Coroutine[object, object, T]) -> T:
    task = asyncio.create_task(coro)
    cancelled: asyncio.CancelledError | None = None
    while not task.done():
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            cancelled = exc
    result = await task
    if cancelled is not None:
        raise cancelled
    return result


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


async def delete_verified_branch(
    repo_base: Path, worktree_id: str, expected_oid: str, run_git_fn: GitRunner
) -> None:
    expected_ref = f"refs/heads/harness/{worktree_id}"
    pre = await query_ref_state(repo_base, expected_ref, run_git_fn)
    if pre.state != "present" or pre.oid != expected_oid:
        raise HarnessError(
            ErrorCode.CONFLICT,
            pre.detail or f"Branch 'harness/{worktree_id}' changed before deletion",
            HTTP_CONFLICT,
        )
    del_code, _, del_err = await run_git_fn(
        repo_base, ("update-ref", "-d", expected_ref, expected_oid), False
    )
    post = await query_ref_state(repo_base, expected_ref, run_git_fn)
    if del_code != 0 or post.state != "absent":
        msg = del_err.strip() or post.detail or f"Failed to delete branch 'harness/{worktree_id}'"
        raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)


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
    from core.worktree_ownership import inspect_worktree_registration

    expected_ref = f"refs/heads/harness/{worktree_id}"
    ref_res = await query_ref_state(repo_base, expected_ref, run_git_fn)
    if ref_res.state == "error":
        raise HarnessError(
            ErrorCode.CONFLICT,
            ref_res.detail or f"Failed to query branch 'harness/{worktree_id}'",
            HTTP_CONFLICT,
        )
    if ref_res.state == "absent" or ref_res.oid is None:
        await run_git_fn(repo_base, ("worktree", "prune"), False)
        return base_commit
    actual_oid = ref_res.oid
    reg = await inspect_worktree_registration(repo_base, wt_path, expected_ref, run_git_fn)
    _, td_oid = await read_teardown_oid(repo_base, worktree_id)
    git_owned = reg.porcelain_ok and reg.is_registered and reg.reg_ref == expected_ref
    if (
        not reg.porcelain_ok
        or reg.ref_elsewhere
        or not (git_owned or (bool(td_oid) and td_oid == actual_oid))
    ):
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Git branch 'harness/{worktree_id}' already exists and is not managed by Harness",
            HTTP_CONFLICT,
        )
    await record_teardown_oid(repo_base, worktree_id, actual_oid)
    await run_git_fn(repo_base, ("worktree", "prune"), False)
    await delete_verified_branch(repo_base, worktree_id, actual_oid, run_git_fn)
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
