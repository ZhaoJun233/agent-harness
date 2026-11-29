from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.git_ops import run_git
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.schemas import normalize_id_key

GitRunner = Callable[[Path, Sequence[str], bool], Awaitable[tuple[int, str, str]]]


class TeardownPlan(BaseModel):
    model_config = ConfigDict(frozen=True)
    clean_dir: bool
    foreign_branch: bool = False
    remove_manifest: bool
    delete_branch: bool
    expected_branch_oid: str | None = None
    expected_reg_ref: str | None = None


def plain_workspace_without_artifacts_sync(root: Path, worktree: Path, redirected: bool) -> bool:
    if redirected:
        return False
    paths = [p / ".git" for p in (root, *root.parents)]
    paths.extend((worktree, root / ".harness" / "env-links" / f"{worktree.name}.json"))
    for path in paths:
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        except OSError:
            return False
        return False
    return True


def lexical_norm_path(path: str | Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


class WorktreeRegistration(BaseModel):
    model_config = ConfigDict(frozen=True)
    porcelain_ok: bool
    is_registered: bool
    reg_ref: str | None = None
    is_prunable: bool = False
    is_locked: bool = False
    ref_elsewhere: bool = False


def _inspect_porcelain_sync(
    porcelain: str, expected_wt: Path, expected_ref: str
) -> WorktreeRegistration:
    target = lexical_norm_path(expected_wt)
    registration = WorktreeRegistration(porcelain_ok=True, is_registered=False)
    ref_elsewhere = False
    for stanza in porcelain.rstrip("\0").split("\0\0"):
        fields = {key: val for key, _, val in (item.partition(" ") for item in stanza.split("\0"))}
        if not fields.get("worktree"):
            return WorktreeRegistration(porcelain_ok=False, is_registered=False)
        if lexical_norm_path(fields["worktree"]) == target:
            registration = WorktreeRegistration(
                porcelain_ok=True,
                is_registered=True,
                reg_ref=fields.get("branch"),
                is_prunable="prunable" in fields,
                is_locked="locked" in fields,
            )
        elif expected_ref and normalize_id_key(fields.get("branch") or "") == normalize_id_key(
            expected_ref
        ):
            ref_elsewhere = True
    return registration.model_copy(update={"ref_elsewhere": ref_elsewhere})


async def inspect_worktree_registration(
    repo_root: Path, wt_path: Path, expected_ref: str, run_git_fn: GitRunner = run_git
) -> WorktreeRegistration:
    code, out, err = await run_git_fn(repo_root, ("worktree", "list", "--porcelain", "-z"), False)
    if code != 0 or err.strip():
        return WorktreeRegistration(porcelain_ok=False, is_registered=False)
    return await asyncio.to_thread(_inspect_porcelain_sync, out, wt_path, expected_ref)


async def require_released_registration(repo: Path, wt_id: str, git: GitRunner) -> None:
    path = repo / ".harness" / "worktrees" / wt_id
    reg = await inspect_worktree_registration(repo, path, f"refs/heads/harness/{wt_id}", git)
    if not reg.porcelain_ok or reg.is_registered or reg.ref_elsewhere:
        raise HarnessError(
            ErrorCode.CONFLICT, f"Git has not released worktree '{wt_id}'", HTTP_CONFLICT
        )
    if await asyncio.to_thread(os.path.lexists, path):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Worktree path '{path}' is still present", HTTP_CONFLICT
        )
