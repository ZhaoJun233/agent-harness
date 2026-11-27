"""Git Worktree 目录注册核验、三态引用查询、分支归属校验与残留对账纯协程。"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.env_manifest import read_teardown_oid
from core.git_ops import run_git
from core.worktree_create import (
    GitRunner,
    common_git_dir,
    has_redirected_worktree_segment_sync,
    has_valid_linked_gitfile_sync,
    lexical_norm_path,
)
from core.worktree_create import (
    RefQueryResult as RefQueryResult,
)
from core.worktree_create import (
    query_ref_state as query_ref_state,
)
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.schemas import SAFE_ID_PATTERN

SAFE_WORKTREE_ID_RE = re.compile(SAFE_ID_PATTERN)


class WorktreeRegistration(BaseModel):
    model_config = ConfigDict(frozen=True)
    porcelain_ok: bool
    is_registered: bool
    reg_ref: str | None = None
    is_prunable: bool = False
    ref_elsewhere: bool = False


class TeardownPlan(BaseModel):
    model_config = ConfigDict(frozen=True)
    clean_dir: bool
    prune_git: bool
    remove_manifest: bool
    delete_branch: bool
    expected_branch_oid: str | None = None
    expected_reg_ref: str | None = None


def _conflict(msg: str) -> HarnessError:
    return HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)


def _parse_porcelain_stanzas(porcelain: str) -> list[tuple[str, str | None, bool]]:
    stanzas: list[tuple[str, str | None, bool]] = []
    cur_path, cur_branch, cur_prunable = None, None, False
    for raw_line in [*porcelain.splitlines(), ""]:
        line = raw_line.strip()
        if not line:
            if cur_path is not None:
                stanzas.append((cur_path, cur_branch, cur_prunable))
            cur_path, cur_branch, cur_prunable = None, None, False
        elif line.startswith("worktree "):
            cur_path = line.removeprefix("worktree ").strip()
        elif line.startswith("branch "):
            cur_branch = line.removeprefix("branch ").strip()
        elif line == "prunable" or line.startswith("prunable "):
            cur_prunable = True
    return stanzas


def _inspect_porcelain_sync(
    porcelain: str, expected_wt: Path, expected_ref: str
) -> WorktreeRegistration:
    target = lexical_norm_path(expected_wt)
    is_reg, reg_ref, reg_prunable, ref_elsewhere = False, None, False, False
    for path_str, branch_str, prunable in _parse_porcelain_stanzas(porcelain):
        if lexical_norm_path(path_str) == target:
            is_reg, reg_ref, reg_prunable = True, branch_str, prunable
        elif expected_ref and branch_str == expected_ref:
            ref_elsewhere = True
    return WorktreeRegistration(
        porcelain_ok=True,
        is_registered=is_reg,
        reg_ref=reg_ref,
        is_prunable=reg_prunable,
        ref_elsewhere=ref_elsewhere,
    )


async def inspect_worktree_registration(
    repo_root: Path, wt_path: Path, expected_ref: str | None = None, run_git_fn: GitRunner = run_git
) -> WorktreeRegistration:
    code, out, _ = await run_git_fn(repo_root, ("worktree", "list", "--porcelain"), False)
    if code != 0:
        return WorktreeRegistration(porcelain_ok=False, is_registered=False)
    return await asyncio.to_thread(_inspect_porcelain_sync, out, wt_path, expected_ref or "")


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
    repo_base: Path, worktree_id: str, reg: WorktreeRegistration, actual_oid: str | None
) -> TeardownPlan:
    manifest_exists, td_oid = await read_teardown_oid(repo_base, worktree_id)
    if actual_oid is None:
        return TeardownPlan(
            clean_dir=False, prune_git=True, remove_manifest=manifest_exists, delete_branch=False
        )
    expected_ref = f"refs/heads/harness/{worktree_id}"
    git_owned = reg.is_registered and reg.reg_ref == expected_ref
    if git_owned or (bool(td_oid) and td_oid == actual_oid):
        return TeardownPlan(
            clean_dir=False,
            prune_git=True,
            remove_manifest=True,
            delete_branch=True,
            expected_branch_oid=actual_oid,
            expected_reg_ref=reg.reg_ref,
        )
    if manifest_exists:
        raise _conflict(f"Cannot verify Harness ownership of branch 'harness/{worktree_id}'")
    return TeardownPlan(clean_dir=False, prune_git=True, remove_manifest=False, delete_branch=False)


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
    if not reg.porcelain_ok or reg.ref_elsewhere:
        raise _conflict(f"Cannot safely verify worktree '{worktree_id}' ownership")
    if reg.is_registered and reg.reg_ref not in (None, expected_ref):
        raise _conflict(f"Worktree '{worktree_id}' points to unmanaged ref '{reg.reg_ref}'")
    ref_res = await query_ref_state(repo_base, expected_ref, run_git_fn)
    if ref_res.state == "error":
        raise _conflict(ref_res.detail or f"Failed to verify branch 'harness/{worktree_id}'")
    if not await asyncio.to_thread(os.path.lexists, expected_wt):
        return await _plan_absent_dir(repo_base, worktree_id, reg, ref_res.oid)
    if not (reg.is_registered and not reg.is_prunable):
        raise _conflict(f"Worktree directory '{expected_wt}' is not registered")
    if not await _has_valid_gitfile(repo_base, expected_wt, run_git_fn):
        raise _conflict(f"Worktree '{expected_wt}' failed gitdir ownership check")
    return TeardownPlan(
        clean_dir=True,
        prune_git=True,
        remove_manifest=True,
        delete_branch=ref_res.oid is not None,
        expected_branch_oid=ref_res.oid,
        expected_reg_ref=reg.reg_ref,
    )


async def has_owned_worktree_artifact(repo_root: Path, worktree_id: str) -> bool:
    if not SAFE_WORKTREE_ID_RE.fullmatch(worktree_id):
        return False
    repo_base = await asyncio.to_thread(repo_root.resolve)
    if await asyncio.to_thread(has_redirected_worktree_segment_sync, repo_base, worktree_id):
        return False
    wt_path = repo_base / ".harness" / "worktrees" / worktree_id
    expected_ref = f"refs/heads/harness/{worktree_id}"
    reg = await inspect_worktree_registration(repo_base, wt_path, expected_ref)
    if (
        not reg.porcelain_ok
        or reg.ref_elsewhere
        or (reg.is_registered and reg.reg_ref not in (None, expected_ref))
    ):
        return False
    if await asyncio.to_thread(os.path.lexists, wt_path):
        return (
            reg.is_registered
            and not reg.is_prunable
            and await _has_valid_gitfile(repo_base, wt_path)
        )
    ref_res = await query_ref_state(repo_base, expected_ref)
    if ref_res.state != "present" or ref_res.oid is None:
        return False
    _, td_oid = await read_teardown_oid(repo_base, worktree_id)
    return (reg.is_registered and reg.reg_ref == expected_ref) or (
        bool(td_oid) and td_oid == ref_res.oid
    )
