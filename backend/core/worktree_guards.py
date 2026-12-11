"""Worktree 提交历史私密路径扫描与父任务快照可继承性校验纯协程。"""

from __future__ import annotations

from collections.abc import Callable, Generator, Sequence
from contextlib import AbstractAsyncContextManager, contextmanager, nullcontext
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from core.env_manifest import is_valid_commit_sha
from core.git_ops import git_commit_args, is_commit_ancestor, run_git
from core.worktree_commits import (
    PROTECTED_TOP_DIRS as PROTECTED_TOP_DIRS,
)
from core.worktree_commits import (
    find_protected_paths_in_commits as find_protected_paths_in_commits,
)
from core.worktree_commits import (
    is_protected_commit_path as is_protected_commit_path,
)
from models.errors import HTTP_CONFLICT, HTTP_FORBIDDEN, ErrorCode, HarnessError
from models.schemas import MergeResult, TaskSpec, TaskStatus, normalize_id_key

WorktreeGuard = Callable[[str, Literal["merge", "remove"]], AbstractAsyncContextManager[None]]


class WorktreeAccess:
    def __init__(self, guard: WorktreeGuard | None) -> None:
        self._guard = guard
        self._preparing: set[str] = set()

    def _available_key(self, worktree_id: str) -> str:
        key = normalize_id_key(worktree_id)
        if key in self._preparing:
            raise HarnessError(
                ErrorCode.CONFLICT, f"Worktree is in use: {worktree_id}", HTTP_CONFLICT
            )
        return key

    @contextmanager
    def preparing(self, worktree_id: str) -> Generator[None]:
        key = self._available_key(worktree_id)
        self._preparing.add(key)
        try:
            yield
        finally:
            self._preparing.remove(key)

    def guard(
        self, worktree_id: str, action: Literal["merge", "remove"]
    ) -> AbstractAsyncContextManager[None]:
        self._available_key(worktree_id)
        return self._guard(worktree_id, action) if self._guard else nullcontext()


class ParentSnapshotRef(BaseModel):
    model_config = ConfigDict(frozen=True)

    commit_sha: str
    merged_into_head: bool


async def verify_clean_merge_target(repo_root: Path) -> str:
    br_code, br_out, _ = await run_git(
        repo_root, ("symbolic-ref", "--quiet", "--short", "HEAD"), check=False
    )
    if br_code != 0 or not br_out.strip():
        raise HarnessError(ErrorCode.CONFLICT, "Cannot merge into detached HEAD", HTTP_CONFLICT)
    mh_code, _, _ = await run_git(
        repo_root, ("rev-parse", "--verify", "--quiet", "MERGE_HEAD"), check=False
    )
    if mh_code == 0:
        raise HarnessError(
            ErrorCode.CONFLICT,
            "Main workspace already has an unfinished merge in progress",
            HTTP_CONFLICT,
        )
    _, dirty_out, _ = await run_git(repo_root, ("status", "--porcelain", "--untracked-files=no"))
    if dirty_out.strip():
        raise HarnessError(
            ErrorCode.CONFLICT,
            "Main workspace has uncommitted changes; commit or stash first",
            HTTP_CONFLICT,
        )
    return br_out.strip()


async def abort_merge_if_active(repo_root: Path) -> None:
    mh_code, _, _ = await run_git(
        repo_root, ("rev-parse", "--verify", "--quiet", "MERGE_HEAD"), check=False
    )
    if mh_code == 0:
        await run_git(repo_root, ("merge", "--abort"), check=False)


async def validate_parent_inheritable(
    repo_root: Path, parent: TaskSpec
) -> ParentSnapshotRef | None:
    if parent.status != TaskStatus.COMPLETED:
        return None
    snap = parent.snapshot_commit
    if not snap:
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Parent task '{parent.task_id}' lacks a verified completion snapshot",
            HTTP_CONFLICT,
        )
    if (
        not is_valid_commit_sha(snap)
        or (
            await run_git(
                repo_root,
                ("rev-parse", "--verify", "--quiet", "--end-of-options", f"{snap}^{{commit}}"),
                check=False,
            )
        )[0]
        != 0
    ):
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Parent task '{parent.task_id}' snapshot commit '{snap}' is missing",
            HTTP_CONFLICT,
        )
    if await is_commit_ancestor(repo_root, snap, "HEAD"):
        return ParentSnapshotRef(commit_sha=snap, merged_into_head=True)
    if parent.worktree_id:
        branch_ref = f"refs/heads/harness/{parent.worktree_id}"
        b_code, _, _ = await run_git(
            repo_root, ("rev-parse", "--verify", "--quiet", branch_ref), check=False
        )
        if b_code == 0 and await is_commit_ancestor(repo_root, snap, branch_ref):
            return ParentSnapshotRef(commit_sha=snap, merged_into_head=False)
    raise HarnessError(
        ErrorCode.CONFLICT,
        f"Parent task '{parent.task_id}' has unmerged changes whose worktree branch is missing",
        HTTP_CONFLICT,
    )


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
        if code != 0:
            raise HarnessError(
                ErrorCode.CONFLICT, f"Parent worktree branch '{branch}' is missing", HTTP_CONFLICT
            )
        refs.append(branch)
    return list(dict.fromkeys(refs))


async def resolve_commit_chain(repo_root: Path, required_refs: Sequence[str]) -> str | None:
    deduped = list(dict.fromkeys(r for r in required_refs if r))
    if not deduped or all([await is_commit_ancestor(repo_root, r, "HEAD") for r in deduped]):
        return None
    for candidate in deduped:
        if candidate != "HEAD" and all(
            [await is_commit_ancestor(repo_root, r, candidate) for r in deduped]
        ):
            hits = await find_protected_paths_in_commits(repo_root, "HEAD", candidate)
            if hits:
                raise HarnessError(
                    ErrorCode.FORBIDDEN,
                    f"Parent branch '{candidate}' contains protected paths: {', '.join(hits)}",
                    HTTP_FORBIDDEN,
                )
            return candidate
    raise HarnessError(
        ErrorCode.CONFLICT,
        f"Incompatible unmerged parent branches: {', '.join(deduped)}",
        HTTP_CONFLICT,
    )


async def resolve_dependency_base(
    repo_root: Path, parent_worktree_ids: Sequence[str | None]
) -> str | None:
    required_refs = await _collect_required_refs(repo_root, parent_worktree_ids)
    return await resolve_commit_chain(repo_root, required_refs)


async def merge_branch_into_head(
    repo_root: Path, worktree_id: str, target_branch: str
) -> MergeResult:
    branch = f"harness/{worktree_id}"
    anc_code, _, _ = await run_git(
        repo_root, ("merge-base", "--is-ancestor", branch, "HEAD"), check=False
    )
    if anc_code == 0:
        return MergeResult(
            worktree_id=worktree_id,
            merged=False,
            target_branch=target_branch,
            detail="No new commits to merge",
        )
    identity = await git_commit_args(repo_root)
    m_code, m_out, m_err = await run_git(
        repo_root, (*identity, "merge", "--no-ff", "-m", f"Merge {branch}", branch), check=False
    )
    if m_code != 0:
        await abort_merge_if_active(repo_root)
        detail = m_err.strip() or m_out.strip() or "Merge conflict"
        raise HarnessError(ErrorCode.CONFLICT, detail, HTTP_CONFLICT)
    _, merged_sha, _ = await run_git(repo_root, ("rev-parse", "HEAD"))
    return MergeResult(
        worktree_id=worktree_id,
        merged=True,
        target_branch=target_branch,
        merge_commit=merged_sha.strip(),
        detail="Merged cleanly",
    )
