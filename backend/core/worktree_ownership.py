"""Git Worktree 目录注册核验、分支归属校验与残留隔离区对账纯协程。"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.env_manifest import read_teardown_oid
from core.git_ops import run_git
from core.worktree_create import (
    has_redirected_worktree_segment_sync,
    has_valid_linked_gitfile_sync,
    lexical_norm_path,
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


def _parse_porcelain_stanzas(porcelain: str) -> list[tuple[str, str | None, bool]]:
    stanzas: list[tuple[str, str | None, bool]] = []
    cur_path: str | None = None
    cur_branch: str | None = None
    cur_prunable = False
    for raw_line in [*porcelain.splitlines(), ""]:
        line = raw_line.strip()
        if not line:
            if cur_path is not None:
                stanzas.append((cur_path, cur_branch, cur_prunable))
            cur_path, cur_branch, cur_prunable = None, None, False
            continue
        if line.startswith("worktree "):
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
    for cur_path, cur_branch, cur_prunable in _parse_porcelain_stanzas(porcelain):
        if lexical_norm_path(cur_path) == target:
            is_reg, reg_ref, reg_prunable = True, cur_branch, cur_prunable
        elif expected_ref and cur_branch == expected_ref:
            ref_elsewhere = True
    return WorktreeRegistration(
        porcelain_ok=True,
        is_registered=is_reg,
        reg_ref=reg_ref,
        is_prunable=reg_prunable,
        ref_elsewhere=ref_elsewhere,
    )


async def inspect_worktree_registration(
    repo_root: Path, wt_path: Path, expected_ref: str | None = None
) -> WorktreeRegistration:
    code, out, _ = await run_git(repo_root, ("worktree", "list", "--porcelain"), check=False)
    if code != 0:
        return WorktreeRegistration(porcelain_ok=False, is_registered=False)
    return await asyncio.to_thread(_inspect_porcelain_sync, out, wt_path, expected_ref or "")


async def _resolve_ref_oid(repo_base: Path, ref_name: str) -> str | None:
    code, out, _ = await run_git(
        repo_base, ("rev-parse", "--verify", "--quiet", ref_name), check=False
    )
    return out.strip() if code == 0 and out.strip() else None


def _conflict(msg: str) -> HarnessError:
    return HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)


async def _verify_present_dir(
    repo_base: Path, expected_wt: Path, reg: WorktreeRegistration, actual_oid: str | None
) -> TeardownPlan:
    if not (reg.porcelain_ok and reg.is_registered and not reg.is_prunable):
        raise _conflict(f"Worktree directory '{expected_wt}' is not registered")
    c_code, c_out, _ = await run_git(repo_base, ("rev-parse", "--git-common-dir"), check=False)
    valid_gitfile = (
        c_code == 0
        and bool(c_out.strip())
        and await asyncio.to_thread(
            has_valid_linked_gitfile_sync, expected_wt, repo_base / c_out.strip()
        )
    )
    if not valid_gitfile:
        raise _conflict(f"Worktree '{expected_wt}' failed gitdir ownership check")
    return TeardownPlan(
        clean_dir=True,
        prune_git=True,
        remove_manifest=True,
        delete_branch=actual_oid is not None,
        expected_branch_oid=actual_oid,
    )


async def verify_teardown_ownership(
    repo_root: Path, worktree_id: str, wt_path: Path
) -> TeardownPlan:
    repo_base = await asyncio.to_thread(repo_root.resolve)
    expected_wt = repo_base / ".harness" / "worktrees" / worktree_id
    if lexical_norm_path(wt_path) != lexical_norm_path(expected_wt) or await asyncio.to_thread(
        has_redirected_worktree_segment_sync, repo_base, worktree_id
    ):
        raise _conflict(f"Worktree path '{wt_path}' contains a redirect")
    expected_ref = f"refs/heads/harness/{worktree_id}"
    reg = await inspect_worktree_registration(repo_base, expected_wt, expected_ref)
    if reg.ref_elsewhere:
        raise _conflict(f"Branch 'harness/{worktree_id}' is checked out elsewhere")
    if reg.is_registered and reg.reg_ref != expected_ref:
        raise _conflict(f"Worktree '{worktree_id}' points to unmanaged ref '{reg.reg_ref}'")
    actual_oid = await _resolve_ref_oid(repo_base, expected_ref)
    if await asyncio.to_thread(os.path.lexists, expected_wt):
        return await _verify_present_dir(repo_base, expected_wt, reg, actual_oid)
    manifest_exists, td_oid = await read_teardown_oid(repo_base, worktree_id)
    if actual_oid is None:
        return TeardownPlan(
            clean_dir=False,
            prune_git=reg.porcelain_ok,
            remove_manifest=manifest_exists,
            delete_branch=False,
        )
    git_owned = reg.porcelain_ok and reg.is_registered and reg.reg_ref == expected_ref
    if git_owned or (bool(td_oid) and td_oid == actual_oid):
        return TeardownPlan(
            clean_dir=False,
            prune_git=reg.porcelain_ok,
            remove_manifest=True,
            delete_branch=True,
            expected_branch_oid=actual_oid,
        )
    if manifest_exists:
        raise _conflict(f"Cannot verify Harness ownership of branch 'harness/{worktree_id}'")
    return TeardownPlan(
        clean_dir=False, prune_git=reg.porcelain_ok, remove_manifest=False, delete_branch=False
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
    if reg.ref_elsewhere or (reg.is_registered and reg.reg_ref != expected_ref):
        return False
    if await asyncio.to_thread(os.path.lexists, wt_path):
        c_code, c_out, _ = await run_git(repo_base, ("rev-parse", "--git-common-dir"), check=False)
        return (
            reg.porcelain_ok
            and reg.is_registered
            and not reg.is_prunable
            and c_code == 0
            and bool(c_out.strip())
            and await asyncio.to_thread(
                has_valid_linked_gitfile_sync, wt_path, repo_base / c_out.strip()
            )
        )
    actual_oid = await _resolve_ref_oid(repo_base, expected_ref)
    if actual_oid is None:
        return False
    _, td_oid = await read_teardown_oid(repo_base, worktree_id)
    return (reg.porcelain_ok and reg.is_registered and reg.reg_ref == expected_ref) or (
        bool(td_oid) and td_oid == actual_oid
    )
