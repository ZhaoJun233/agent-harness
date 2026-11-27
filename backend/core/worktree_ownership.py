"""Git Worktree 目录注册核验、三态引用查询、分支归属校验与残留对账纯协程。"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.env_manifest import read_teardown_oid
from core.git_ops import run_git
from core.teardown_pointers import verify_teardown_pointers
from core.worktree_create import (
    RefQueryResult as RefQueryResult,
)
from core.worktree_create import (
    common_git_dir,
    has_redirected_worktree_segment_sync,
    has_valid_linked_gitfile_sync,
)
from core.worktree_create import (
    query_ref_state as query_ref_state,
)
from core.worktree_registration import GitRunner, inspect_worktree_registration, lexical_norm_path
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.schemas import SAFE_ID_PATTERN

SAFE_WORKTREE_ID_RE = re.compile(SAFE_ID_PATTERN)
WT_REMOVE_RETRIES = 5


class TeardownPlan(BaseModel):
    model_config = ConfigDict(frozen=True)
    clean_dir: bool
    foreign_branch: bool = False
    remove_manifest: bool
    delete_branch: bool
    expected_branch_oid: str | None = None
    expected_reg_ref: str | None = None


def _conflict(msg: str) -> HarnessError:
    return HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)


async def _has_valid_gitfile(
    repo_base: Path, wt_path: Path, run_git_fn: GitRunner = run_git
) -> bool:
    common_dir = await common_git_dir(repo_base, run_git_fn)
    return common_dir is not None and await asyncio.to_thread(
        has_valid_linked_gitfile_sync, wt_path, common_dir
    )


async def verify_active_worktree_dir(
    repo_root: Path, worktree_id: str, wt_path: Path, run_git_fn: GitRunner = run_git
) -> None:
    repo_base = await asyncio.to_thread(repo_root.resolve)
    expected_wt = repo_base / ".harness" / "worktrees" / worktree_id
    if lexical_norm_path(wt_path) != lexical_norm_path(expected_wt) or await asyncio.to_thread(
        has_redirected_worktree_segment_sync, repo_base, worktree_id
    ):
        raise _conflict(f"Worktree '{worktree_id}' contains a redirect")
    reg = await inspect_worktree_registration(
        repo_base, expected_wt, f"refs/heads/harness/{worktree_id}", run_git_fn
    )
    if not (reg.porcelain_ok and reg.is_registered and not reg.is_prunable) or reg.ref_elsewhere:
        raise _conflict(f"Worktree directory '{expected_wt}' is not an active Harness worktree")
    if not await _has_valid_gitfile(repo_base, expected_wt, run_git_fn):
        raise _conflict(f"Worktree '{expected_wt}' failed gitdir ownership check")


async def verify_backoff_teardown_target(
    repo_root: Path,
    worktree_id: str,
    wt_path: Path,
    plan: TeardownPlan,
    run_git_fn: GitRunner = run_git,
) -> bool:
    repo_base = await asyncio.to_thread(repo_root.resolve)
    if await asyncio.to_thread(has_redirected_worktree_segment_sync, repo_base, worktree_id):
        raise _conflict(f"Worktree '{worktree_id}' redirected")
    if not await asyncio.to_thread(os.path.lexists, wt_path):
        return False
    expected_ref = f"refs/heads/harness/{worktree_id}"
    reg = await inspect_worktree_registration(repo_base, wt_path, expected_ref, run_git_fn)
    valid_reg = (
        reg.porcelain_ok
        and reg.is_registered
        and not reg.is_prunable
        and not reg.is_locked
        and not reg.ref_elsewhere
        and reg.reg_ref == plan.expected_reg_ref
    )
    if not valid_reg or not await _has_valid_gitfile(repo_base, wt_path, run_git_fn):
        raise _conflict(f"Worktree '{worktree_id}' registration changed during teardown")
    if plan.expected_branch_oid:
        ref_res = await query_ref_state(repo_base, expected_ref, run_git_fn)
        if ref_res.state != "present" or ref_res.oid != plan.expected_branch_oid:
            raise _conflict(f"Branch 'harness/{worktree_id}' changed during teardown")
    return True


async def _plan_absent_dir(
    repo_base: Path, worktree_id: str, actual_oid: str | None
) -> TeardownPlan:
    manifest_exists, td_oid = await read_teardown_oid(repo_base, worktree_id)
    if actual_oid is None:
        return TeardownPlan(clean_dir=False, remove_manifest=manifest_exists, delete_branch=False)
    if td_oid and td_oid == actual_oid:
        return TeardownPlan(
            clean_dir=False,
            remove_manifest=True,
            delete_branch=True,
            expected_branch_oid=actual_oid,
        )
    if manifest_exists:
        raise _conflict(f"Cannot verify Harness ownership of branch 'harness/{worktree_id}'")
    return TeardownPlan(
        clean_dir=False, remove_manifest=False, delete_branch=False, foreign_branch=True
    )


async def remove_git_worktree_with_backoff(
    repo: Path, path: Path, plan: TeardownPlan, git: GitRunner
) -> None:
    detail = ""
    for attempt in range(WT_REMOVE_RETRIES):
        if not await verify_backoff_teardown_target(repo, path.name, path, plan, git):
            return
        await verify_teardown_pointers(repo, path, allow_graft=False, git=git)
        code, _, detail = await git(repo, ("worktree", "remove", "--force", str(path)), False)
        if code == 0 or not await asyncio.to_thread(os.path.lexists, path):
            return
        if attempt + 1 < WT_REMOVE_RETRIES:
            await asyncio.sleep(0.08 * (attempt + 1))
    raise _conflict(detail.strip() or f"Failed to remove git worktree '{path}'")


async def verify_teardown_ownership(
    repo_root: Path, worktree_id: str, wt_path: Path, run_git_fn: GitRunner = run_git
) -> TeardownPlan:
    repo_base = await asyncio.to_thread(repo_root.resolve)
    expected_wt = repo_base / ".harness" / "worktrees" / worktree_id
    if lexical_norm_path(wt_path) != lexical_norm_path(expected_wt) or await asyncio.to_thread(
        has_redirected_worktree_segment_sync, repo_base, worktree_id
    ):
        raise _conflict(f"Worktree path '{wt_path}' contains a redirect")
    expected_ref = f"refs/heads/harness/{worktree_id}"
    reg = await inspect_worktree_registration(repo_base, expected_wt, expected_ref, run_git_fn)
    if not reg.porcelain_ok or reg.ref_elsewhere or reg.is_locked:
        raise _conflict(f"Cannot safely verify worktree '{worktree_id}' ownership")
    if reg.is_registered and reg.reg_ref not in (None, expected_ref):
        raise _conflict(f"Worktree '{worktree_id}' points to unmanaged ref '{reg.reg_ref}'")
    ref_res = await query_ref_state(repo_base, expected_ref, run_git_fn)
    if ref_res.state == "error":
        raise _conflict(ref_res.detail or f"Failed to verify branch 'harness/{worktree_id}'")
    if not await asyncio.to_thread(os.path.lexists, expected_wt):
        if reg.is_registered:
            raise _conflict(f"Worktree '{worktree_id}' is offline but still registered")
        return await _plan_absent_dir(repo_base, worktree_id, ref_res.oid)
    if not (reg.is_registered and not reg.is_prunable):
        raise _conflict(f"Worktree directory '{expected_wt}' is not registered")
    if not await _has_valid_gitfile(repo_base, expected_wt, run_git_fn):
        raise _conflict(f"Worktree '{expected_wt}' failed gitdir ownership check")
    return TeardownPlan(
        clean_dir=True,
        remove_manifest=True,
        delete_branch=ref_res.oid is not None,
        expected_branch_oid=ref_res.oid,
        expected_reg_ref=reg.reg_ref,
    )


async def has_owned_worktree_artifact(repo_root: Path, worktree_id: str) -> bool:
    if not SAFE_WORKTREE_ID_RE.fullmatch(worktree_id):
        raise _conflict(f"Invalid worktree ID: {worktree_id}")
    repo_base = await asyncio.to_thread(repo_root.resolve)
    wt_path = repo_base / ".harness" / "worktrees" / worktree_id
    if await asyncio.to_thread(_plain_workspace_without_artifacts, repo_base, wt_path):
        return False
    plan = await verify_teardown_ownership(repo_base, worktree_id, wt_path)
    if plan.foreign_branch:
        raise _conflict(f"Branch 'harness/{worktree_id}' belongs to another owner")
    return plan.clean_dir or plan.delete_branch or plan.remove_manifest


def _plain_workspace_without_artifacts(root: Path, worktree: Path) -> bool:
    paths = [p / ".git" for p in (root, *root.parents)]
    paths.extend((worktree, root / ".harness" / "env-links" / f"{worktree.name}.json"))
    if has_redirected_worktree_segment_sync(root, worktree.name):
        return False
    for path in paths:
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        except OSError:
            return False
        return False
    return True
