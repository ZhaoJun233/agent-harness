"""Git Worktree 并行工作区隔离、环境嫁接、Diff 提取、分支合并与安全清理管理器。"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Sequence
from pathlib import Path

from core.git_ops import (
    collect_worktree_diff,
    create_snapshot_commit,
    ensure_harness_excluded,
    force_remove_dir,
    git_commit_args,
    resolve_git_toplevel,
    run_git,
)
from core.worktree_env import graft_worktree_env, load_env_manifest, ungraft_worktree_env
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import WorktreeDiffResponse
from models.schemas import MergeResult, WorkspaceInfo, WorktreeInfo

SAFE_WORKTREE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")


class WorktreeManager:
    def __init__(self, repo_root: Path) -> None:
        self._repo_root = repo_root
        self._git_lock = asyncio.Lock()

    @property
    def repo_root(self) -> Path:
        return self._repo_root

    def _worktree_dir(self, worktree_id: str) -> Path:
        if not SAFE_WORKTREE_ID_RE.match(worktree_id):
            raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid worktree_id: '{worktree_id}'")
        return self._repo_root / ".harness" / "worktrees" / worktree_id

    async def _sync_toplevel(self) -> bool:
        top_root = await resolve_git_toplevel(self._repo_root)
        if top_root is None:
            return False
        self._repo_root = top_root
        return True

    async def _verify_clean_merge_target(self) -> str:
        br_code, br_out, _ = await run_git(
            self._repo_root, ("symbolic-ref", "--quiet", "--short", "HEAD"), check=False
        )
        if br_code != 0 or not br_out.strip():
            raise HarnessError(ErrorCode.CONFLICT, "Cannot merge into detached HEAD", HTTP_CONFLICT)
        mh_code, _, _ = await run_git(
            self._repo_root, ("rev-parse", "--verify", "--quiet", "MERGE_HEAD"), check=False
        )
        if mh_code == 0:
            raise HarnessError(
                ErrorCode.CONFLICT,
                "Main workspace already has an unfinished merge in progress",
                HTTP_CONFLICT,
            )
        _, dirty_out, _ = await run_git(
            self._repo_root, ("status", "--porcelain", "--untracked-files=no")
        )
        if dirty_out.strip():
            raise HarnessError(
                ErrorCode.CONFLICT,
                "Main workspace has uncommitted changes; commit or stash first",
                HTTP_CONFLICT,
            )
        return br_out.strip()

    async def _abort_failed_merge(
        self, worktree_id: str, wt_path: Path, saved_base: str | None
    ) -> None:
        mh_code, _, _ = await run_git(
            self._repo_root, ("rev-parse", "--verify", "--quiet", "MERGE_HEAD"), check=False
        )
        if mh_code == 0:
            await run_git(self._repo_root, ("merge", "--abort"), check=False)
        if saved_base is not None:
            await graft_worktree_env(self._repo_root, worktree_id, wt_path, saved_base)

    async def inspect_repo(self, recent_workspaces: Sequence[str] = ()) -> WorkspaceInfo:
        async with self._git_lock:
            if not await self._sync_toplevel():
                return WorkspaceInfo(
                    repo_root=str(self._repo_root),
                    is_git_repo=False,
                    recent_workspaces=tuple(recent_workspaces),
                )
            await ensure_harness_excluded(self._repo_root)
            br_code, br_out, _ = await run_git(
                self._repo_root, ("symbolic-ref", "--quiet", "--short", "HEAD"), check=False
            )
            head_code, head_out, _ = await run_git(
                self._repo_root, ("rev-parse", "--quiet", "--verify", "HEAD"), check=False
            )
            branch = br_out.strip() if br_code == 0 else ("HEAD" if head_code == 0 else None)
            head_commit = head_out.strip() if head_code == 0 else None
            return WorkspaceInfo(
                repo_root=str(self._repo_root),
                branch=branch,
                head_commit=head_commit,
                is_git_repo=True,
                recent_workspaces=tuple(recent_workspaces),
            )

    async def create_worktree(self, worktree_id: str, base_ref: str | None = None) -> WorktreeInfo:
        async with self._git_lock:
            await self._sync_toplevel()
            wt_path = self._worktree_dir(worktree_id)
            if await asyncio.to_thread(wt_path.exists):
                raise HarnessError(
                    ErrorCode.CONFLICT, f"Worktree already exists: {worktree_id}", HTTP_CONFLICT
                )
            target_ref = base_ref or "HEAD"
            ref_code, sha_out, _ = await run_git(
                self._repo_root, ("rev-parse", "--quiet", "--verify", target_ref), check=False
            )
            if ref_code != 0 or not sha_out.strip():
                raise HarnessError(
                    ErrorCode.VALIDATION_ERROR,
                    f"Cannot resolve base commit '{target_ref}'; ensure repository has commits",
                )
            base_commit = sha_out.strip()
            branch = f"harness/{worktree_id}"
            await asyncio.to_thread(wt_path.parent.mkdir, parents=True, exist_ok=True)
            await run_git(self._repo_root, ("worktree", "prune"), check=False)
            await run_git(self._repo_root, ("branch", "-D", branch), check=False)
            await run_git(
                self._repo_root, ("worktree", "add", "-b", branch, str(wt_path), base_commit)
            )
            grafted = await graft_worktree_env(self._repo_root, worktree_id, wt_path, base_commit)
            await ensure_harness_excluded(self._repo_root, grafted)
            return WorktreeInfo(
                worktree_id=worktree_id,
                branch=branch,
                worktree_path=str(wt_path),
                base_commit=base_commit,
                grafted_paths=grafted,
            )

    async def get_diff(self, worktree_id: str) -> WorktreeDiffResponse:
        wt_path = self._worktree_dir(worktree_id)
        if not await asyncio.to_thread(wt_path.is_dir):
            raise HarnessError(
                ErrorCode.NOT_FOUND, f"Worktree not found: {worktree_id}", HTTP_NOT_FOUND
            )
        saved_base, grafted_set = await load_env_manifest(self._repo_root, worktree_id)
        if saved_base is None:
            _, head_out, _ = await run_git(wt_path, ("rev-parse", "HEAD"))
            saved_base = head_out.strip()
        diff_text, files = await collect_worktree_diff(wt_path, saved_base, grafted_set)
        return WorktreeDiffResponse(
            worktree_id=worktree_id,
            base_commit=saved_base,
            diff=diff_text,
            files=files,
        )

    async def merge_worktree(
        self, worktree_id: str, commit_message: str | None = None
    ) -> MergeResult:
        async with self._git_lock:
            wt_path = self._worktree_dir(worktree_id)
            if not await asyncio.to_thread(wt_path.is_dir):
                raise HarnessError(
                    ErrorCode.NOT_FOUND, f"Worktree not found: {worktree_id}", HTTP_NOT_FOUND
                )
            target_branch = await self._verify_clean_merge_target()
            saved_base, grafted_set = await load_env_manifest(self._repo_root, worktree_id)
            await ungraft_worktree_env(self._repo_root, worktree_id, wt_path, remove_manifest=False)
            msg = commit_message or f"chore(harness): snapshot {worktree_id}"
            await create_snapshot_commit(wt_path, msg, tuple(grafted_set))
            branch = f"harness/{worktree_id}"
            anc_code, _, _ = await run_git(
                self._repo_root, ("merge-base", "--is-ancestor", branch, "HEAD"), check=False
            )
            if anc_code == 0:
                if saved_base is not None:
                    await graft_worktree_env(self._repo_root, worktree_id, wt_path, saved_base)
                return MergeResult(
                    worktree_id=worktree_id,
                    merged=False,
                    target_branch=target_branch,
                    detail="No new commits to merge",
                )
            identity = await git_commit_args(self._repo_root)
            m_code, m_out, m_err = await run_git(
                self._repo_root,
                (*identity, "merge", "--no-ff", "-m", f"Merge {branch}", branch),
                check=False,
            )
            if m_code != 0:
                await self._abort_failed_merge(worktree_id, wt_path, saved_base)
                detail = m_err.strip() or m_out.strip() or "Merge conflict"
                raise HarnessError(ErrorCode.CONFLICT, detail, HTTP_CONFLICT)
            _, merged_sha, _ = await run_git(self._repo_root, ("rev-parse", "HEAD"))
            return MergeResult(
                worktree_id=worktree_id,
                merged=True,
                target_branch=target_branch,
                merge_commit=merged_sha.strip(),
                detail="Merged cleanly",
            )

    async def remove_worktree(
        self, worktree_id: str, protected_ids: frozenset[str] = frozenset()
    ) -> None:
        if worktree_id in protected_ids:
            raise HarnessError(
                ErrorCode.CONFLICT,
                f"Worktree {worktree_id} is required by an unfinished dependent task",
                HTTP_CONFLICT,
            )
        async with self._git_lock:
            wt_path = self._worktree_dir(worktree_id)
            await ungraft_worktree_env(self._repo_root, worktree_id, wt_path, remove_manifest=True)
            await run_git(
                self._repo_root, ("worktree", "remove", "--force", str(wt_path)), check=False
            )
            await force_remove_dir(wt_path)
            await run_git(self._repo_root, ("worktree", "prune"), check=False)
            await run_git(self._repo_root, ("branch", "-D", f"harness/{worktree_id}"), check=False)
