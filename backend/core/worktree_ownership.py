"""Git Worktree 目录注册核验、分支归属校验与残留隔离区对账纯协程。"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.env_manifest import manifest_path
from core.git_ops import run_git
from core.worktree_env import has_owned_branch_manifest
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


def _norm_path(path: Path) -> str:
    return os.path.normcase(str(path.resolve()))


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
    porcelain: str, wt_path: Path, expected_ref: str
) -> WorktreeRegistration:
    target = _norm_path(wt_path)
    is_reg, reg_ref, reg_prunable, ref_elsewhere = False, None, False, False
    for cur_path, cur_branch, cur_prunable in _parse_porcelain_stanzas(porcelain):
        try:
            matched = _norm_path(Path(cur_path)) == target
        except OSError:
            matched = False
        if matched:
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


def _has_valid_linked_gitfile_sync(wt_path: Path, common_git_dir: Path) -> bool:
    git_entry = wt_path / ".git"
    if os.path.islink(git_entry) or os.path.isjunction(git_entry) or not git_entry.is_file():
        return False
    try:
        first_line = git_entry.read_text(encoding="utf-8", errors="replace").splitlines()[0].strip()
        if not first_line.startswith("gitdir:"):
            return False
        raw_target = first_line.removeprefix("gitdir:").strip()
        if not raw_target:
            return False
        linked_gitdir = (wt_path / raw_target).resolve()
        expected_parent = _norm_path(common_git_dir / "worktrees")
        return (
            linked_gitdir.is_dir()
            and (linked_gitdir / "gitdir").is_file()
            and _norm_path(linked_gitdir.parent) == expected_parent
        )
    except (OSError, IndexError):
        return False


async def inspect_worktree_registration(
    repo_root: Path, wt_path: Path, expected_ref: str | None = None
) -> WorktreeRegistration:
    code, out, _ = await run_git(repo_root, ("worktree", "list", "--porcelain"), check=False)
    if code != 0:
        return WorktreeRegistration(porcelain_ok=False, is_registered=False)
    return await asyncio.to_thread(_inspect_porcelain_sync, out, wt_path, expected_ref or "")


async def verify_teardown_ownership(
    repo_root: Path, worktree_id: str, wt_path: Path
) -> TeardownPlan:
    expected_ref = f"refs/heads/harness/{worktree_id}"
    m_path = manifest_path(repo_root, worktree_id)
    manifest_exists = await asyncio.to_thread(os.path.lexists, m_path)
    manifest_owned = await has_owned_branch_manifest(repo_root, worktree_id)
    reg = await inspect_worktree_registration(repo_root, wt_path, expected_ref)
    dir_exists = await asyncio.to_thread(os.path.lexists, wt_path)
    if reg.ref_elsewhere:
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Git branch 'harness/{worktree_id}' is checked out at another worktree",
            HTTP_CONFLICT,
        )
    if reg.is_registered and reg.reg_ref != expected_ref:
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Git worktree '{worktree_id}' points to unmanaged ref '{reg.reg_ref}'",
            HTTP_CONFLICT,
        )
    if dir_exists:
        if not (reg.porcelain_ok and reg.is_registered and not reg.is_prunable):
            raise HarnessError(
                ErrorCode.CONFLICT,
                f"Worktree directory '{wt_path}' is not registered as a Harness worktree",
                HTTP_CONFLICT,
            )
        c_code, c_out, _ = await run_git(repo_root, ("rev-parse", "--git-common-dir"), check=False)
        if (
            c_code != 0
            or not c_out.strip()
            or not await asyncio.to_thread(
                _has_valid_linked_gitfile_sync, wt_path, repo_root / c_out.strip()
            )
        ):
            raise HarnessError(
                ErrorCode.CONFLICT,
                f"Worktree directory '{wt_path}' failed gitdir ownership check",
                HTTP_CONFLICT,
            )
        return TeardownPlan(
            clean_dir=True, prune_git=True, remove_manifest=manifest_exists, delete_branch=True
        )
    git_owned = reg.is_registered and reg.reg_ref == expected_ref
    branch_owned = manifest_owned or git_owned
    return TeardownPlan(
        clean_dir=False,
        prune_git=reg.porcelain_ok,
        remove_manifest=manifest_exists and branch_owned,
        delete_branch=branch_owned,
    )


async def has_owned_worktree_artifact(repo_root: Path, worktree_id: str) -> bool:
    if not SAFE_WORKTREE_ID_RE.fullmatch(worktree_id):
        return False
    wt_path = repo_root / ".harness" / "worktrees" / worktree_id
    expected_ref = f"refs/heads/harness/{worktree_id}"
    reg = await inspect_worktree_registration(repo_root, wt_path, expected_ref)
    if reg.ref_elsewhere or (reg.is_registered and reg.reg_ref != expected_ref):
        return False
    if await asyncio.to_thread(os.path.lexists, wt_path):
        return reg.porcelain_ok and reg.is_registered and not reg.is_prunable
    return (reg.is_registered and reg.reg_ref == expected_ref) or await has_owned_branch_manifest(
        repo_root, worktree_id
    )
