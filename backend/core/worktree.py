"""Git Worktree 并行工作区隔离、环境嫁接、Diff 提取、分支合并与安全清理管理器。"""

from __future__ import annotations

import asyncio
import os
import re
from collections.abc import Callable, Sequence
from contextlib import AbstractAsyncContextManager, nullcontext
from pathlib import Path
from typing import Literal

from core.env_manifest import record_teardown_oid
from core.git_ops import (
    create_snapshot_commit,
    ensure_harness_excluded,
    resolve_git_toplevel,
    run_git,
)
from core.worktree_create import (
    has_redirected_worktree_segment_sync,
    prepare_worktree_create,
    rollback_failed_create,
)
from core.worktree_diff import collect_worktree_diff
from core.worktree_env import (
    graft_worktree_env,
    load_env_manifest,
    remove_env_manifest,
    ungraft_worktree_env,
)
from core.worktree_guards import (
    abort_merge_if_active,
    find_protected_paths_in_commits,
    merge_branch_into_head,
    verify_clean_merge_target,
)
from core.worktree_ownership import TeardownPlan, verify_teardown_ownership
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import WorktreeDiffResponse
from models.schemas import SAFE_ID_PATTERN, MergeResult, WorkspaceInfo, WorktreeInfo

SAFE_WORKTREE_ID_RE = re.compile(SAFE_ID_PATTERN)
WT_REMOVE_RETRIES = 5
WorktreeGuard = Callable[[str, Literal["merge", "remove"]], AbstractAsyncContextManager[None]]


class WorktreeManager:
    def __init__(self, repo_root: Path, guard: WorktreeGuard | None = None) -> None:
        self._repo_root = repo_root
        self._guard = guard
        self._git_lock = asyncio.Lock()

    @property
    def repo_root(self) -> Path:
        return self._repo_root

    def _worktree_dir(self, worktree_id: str) -> Path:
        if not SAFE_WORKTREE_ID_RE.fullmatch(worktree_id):
            raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid worktree_id: '{worktree_id}'")
        return self._repo_root / ".harness" / "worktrees" / worktree_id

    async def _sync_toplevel(self) -> bool:
        resolved = await asyncio.to_thread(self._repo_root.resolve)
        self._repo_root = resolved
        if not await asyncio.to_thread(resolved.is_dir):
            return False
        top_root = await resolve_git_toplevel(resolved)
        if top_root is None:
            return False
        self._repo_root = top_root
        return True

    async def _remove_git_worktree_with_backoff(self, worktree_id: str, wt_path: Path) -> None:
        last_err = ""
        for attempt in range(WT_REMOVE_RETRIES):
            redirected = await asyncio.to_thread(
                has_redirected_worktree_segment_sync, self._repo_root, worktree_id
            )
            if redirected:
                msg = f"Worktree '{worktree_id}' redirected"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            if not await asyncio.to_thread(os.path.lexists, wt_path):
                return
            rm_code, _, rm_err = await run_git(
                self._repo_root, ("worktree", "remove", "--force", str(wt_path)), check=False
            )
            if rm_code == 0 or not await asyncio.to_thread(os.path.lexists, wt_path):
                return
            last_err = rm_err.strip()
            if attempt + 1 < WT_REMOVE_RETRIES:
                await asyncio.sleep(0.08 * (attempt + 1))
        detail = last_err or f"Failed to remove git worktree '{worktree_id}'"
        raise HarnessError(ErrorCode.CONFLICT, detail, HTTP_CONFLICT)

    async def _execute_teardown(self, worktree_id: str, wt_path: Path, plan: TeardownPlan) -> None:
        if plan.expected_branch_oid:
            await record_teardown_oid(self._repo_root, worktree_id, plan.expected_branch_oid)
        if plan.clean_dir:
            await ungraft_worktree_env(self._repo_root, worktree_id, wt_path, remove_manifest=False)
            await self._remove_git_worktree_with_backoff(worktree_id, wt_path)
        if plan.prune_git:
            await run_git(self._repo_root, ("worktree", "prune"), check=False)
        if plan.delete_branch:
            br_code, _, br_err = await run_git(
                self._repo_root, ("branch", "-D", f"harness/{worktree_id}"), check=False
            )
            ref_code, _, _ = await run_git(
                self._repo_root,
                ("show-ref", "--verify", "--quiet", f"refs/heads/harness/{worktree_id}"),
                check=False,
            )
            if br_code != 0 or ref_code == 0:
                detail = br_err.strip() or f"Failed to delete branch 'harness/{worktree_id}'"
                raise HarnessError(ErrorCode.CONFLICT, detail, HTTP_CONFLICT)
        if plan.remove_manifest:
            await remove_env_manifest(self._repo_root, worktree_id)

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
            if not await self._sync_toplevel():
                raise HarnessError(
                    ErrorCode.VALIDATION_ERROR,
                    f"Workspace is not a valid Git repository: {self._repo_root}",
                )
            wt_path = self._worktree_dir(worktree_id)
            base_commit = await prepare_worktree_create(
                self._repo_root, worktree_id, base_ref, run_git
            )
            branch = f"harness/{worktree_id}"
            branch_created = False
            try:
                await run_git(
                    self._repo_root, ("worktree", "add", "-b", branch, str(wt_path), base_commit)
                )
                branch_created = True
                grafted = await graft_worktree_env(
                    self._repo_root, worktree_id, wt_path, base_commit
                )
                await ensure_harness_excluded(self._repo_root, grafted)
            except BaseException:
                await asyncio.shield(
                    rollback_failed_create(
                        self._repo_root, worktree_id, wt_path, branch_created, run_git
                    )
                )
                raise
            return WorktreeInfo(
                worktree_id=worktree_id,
                branch=branch,
                worktree_path=str(wt_path),
                base_commit=base_commit,
                grafted_paths=grafted,
            )

    async def _require_existing_wt(self, worktree_id: str) -> tuple[Path, str, frozenset[str]]:
        wt_path = self._worktree_dir(worktree_id)
        if await asyncio.to_thread(
            has_redirected_worktree_segment_sync, self._repo_root, worktree_id
        ):
            raise HarnessError(
                ErrorCode.CONFLICT, f"Worktree '{worktree_id}' contains a redirect", HTTP_CONFLICT
            )
        if not await asyncio.to_thread(wt_path.is_dir):
            raise HarnessError(
                ErrorCode.NOT_FOUND, f"Worktree not found: {worktree_id}", HTTP_NOT_FOUND
            )
        saved_base, grafted_set = await load_env_manifest(self._repo_root, worktree_id)
        if saved_base is None:
            _, wt_head, _ = await run_git(wt_path, ("rev-parse", "HEAD"))
            saved_base = wt_head.strip()
        return wt_path, saved_base, grafted_set

    async def get_diff(self, worktree_id: str) -> WorktreeDiffResponse:
        async with self._git_lock:
            await self._sync_toplevel()
            wt_path, saved_base, grafted_set = await self._require_existing_wt(worktree_id)
            diff_text, files = await collect_worktree_diff(wt_path, saved_base, grafted_set)
            return WorktreeDiffResponse(
                worktree_id=worktree_id, base_commit=saved_base, diff=diff_text, files=files
            )

    async def merge_worktree(
        self, worktree_id: str, commit_message: str | None = None
    ) -> MergeResult:
        async with self._git_lock:
            await self._sync_toplevel()
            scope = self._guard(worktree_id, "merge") if self._guard is not None else nullcontext()
            async with scope:
                wt_path, saved_base, grafted_set = await self._require_existing_wt(worktree_id)
                target_branch = await verify_clean_merge_target(self._repo_root)
                try:
                    await ungraft_worktree_env(self._repo_root, worktree_id, wt_path, False)
                    msg = commit_message or f"chore(harness): snapshot {worktree_id}"
                    await create_snapshot_commit(wt_path, msg, tuple(grafted_set))
                    hits = await find_protected_paths_in_commits(
                        self._repo_root, "HEAD", f"harness/{worktree_id}", tuple(grafted_set)
                    )
                    if hits:
                        msg = f"Refusing to merge: protected paths in history ({', '.join(hits)})"
                        raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
                    return await merge_branch_into_head(self._repo_root, worktree_id, target_branch)
                except BaseException:
                    await asyncio.shield(abort_merge_if_active(self._repo_root))
                    raise
                finally:
                    await asyncio.shield(
                        graft_worktree_env(self._repo_root, worktree_id, wt_path, saved_base)
                    )

    async def remove_worktree(
        self, worktree_id: str, protected_ids: frozenset[str] = frozenset()
    ) -> None:
        if worktree_id in protected_ids:
            msg = f"Worktree {worktree_id} has dependents"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
        async with self._git_lock:
            await self._sync_toplevel()
            wt_path = self._worktree_dir(worktree_id)
            scope = self._guard(worktree_id, "remove") if self._guard is not None else nullcontext()
            async with scope:
                plan = await verify_teardown_ownership(self._repo_root, worktree_id, wt_path)
                await asyncio.shield(self._execute_teardown(worktree_id, wt_path, plan))
