"""Git Worktree 并行工作区隔离、环境嫁接、Diff 提取、分支合并与安全清理管理器。"""

from __future__ import annotations

import asyncio
import os
import re
from collections.abc import Callable, Sequence
from contextlib import AbstractAsyncContextManager, nullcontext, suppress
from pathlib import Path
from typing import Literal

from core.env_manifest import record_teardown_oid
from core.git_ops import (
    create_snapshot_commit,
    ensure_harness_excluded,
    resolve_git_toplevel,
    run_git,
)
from core.teardown_pointers import verify_teardown_pointers
from core.worktree_commits import inspect_repo_info, non_git_workspace_info
from core.worktree_create import (
    await_uninterruptible,
    delete_verified_branch,
    prepare_worktree_create,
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
from core.worktree_ownership import (
    TeardownPlan,
    query_ref_state,
    remove_git_worktree_with_backoff,
    verify_active_worktree_dir,
    verify_teardown_ownership,
)
from core.worktree_registration import require_released_registration
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import WorktreeDiffResponse
from models.schemas import SAFE_ID_PATTERN, MergeResult, WorkspaceInfo, WorktreeInfo

SAFE_WORKTREE_ID_RE = re.compile(SAFE_ID_PATTERN)
WorktreeGuard = Callable[[str, Literal["merge", "remove"]], AbstractAsyncContextManager[None]]


class WorktreeManager:
    def __init__(self, repo_root: Path, guard: WorktreeGuard | None = None) -> None:
        self._repo_root = repo_root
        self._bound_root: Path | None = None
        self._guard = guard
        self._git_lock = asyncio.Lock()

    @property
    def repo_root(self) -> Path:
        return self._repo_root

    @property
    def repo_lock(self) -> asyncio.Lock:
        return self._git_lock

    def _worktree_dir(self, worktree_id: str) -> Path:
        if not SAFE_WORKTREE_ID_RE.fullmatch(worktree_id):
            raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid worktree_id: '{worktree_id}'")
        return self._repo_root / ".harness" / "worktrees" / worktree_id

    async def _sync_toplevel(self) -> bool:
        resolved = await asyncio.to_thread(self._repo_root.resolve)
        self._repo_root = resolved
        if not await asyncio.to_thread(resolved.is_dir):
            self._bound_root = self._bound_root or resolved
            return False
        top_root = await resolve_git_toplevel(resolved)
        if top_root is None:
            self._bound_root = self._bound_root or resolved
            return False
        if self._bound_root is not None and not top_root.is_relative_to(self._bound_root):
            return False
        self._bound_root = self._bound_root or top_root
        self._repo_root = top_root
        return True

    async def _execute_teardown(self, worktree_id: str, wt_path: Path, plan: TeardownPlan) -> None:
        if plan.expected_branch_oid:
            await record_teardown_oid(self._repo_root, worktree_id, plan.expected_branch_oid)
        if plan.clean_dir:
            await verify_teardown_pointers(self._repo_root, wt_path, allow_graft=True, git=run_git)
            await ungraft_worktree_env(self._repo_root, worktree_id, wt_path, remove_manifest=False)
            await remove_git_worktree_with_backoff(self._repo_root, wt_path, plan, run_git)
        if plan.delete_branch and plan.expected_branch_oid:
            await delete_verified_branch(
                self._repo_root, worktree_id, plan.expected_branch_oid, run_git
            )
        else:
            await require_released_registration(self._repo_root, worktree_id, run_git)
            ref = await query_ref_state(
                self._repo_root, f"refs/heads/harness/{worktree_id}", run_git
            )
            if ref.state != "absent":
                msg = ref.detail or "Branch not absent"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
        if plan.remove_manifest:
            await remove_env_manifest(self._repo_root, worktree_id)

    async def inspect_repo(self, recent_workspaces: Sequence[str] = ()) -> WorkspaceInfo:
        async with self._git_lock:
            if not await self._sync_toplevel():
                return non_git_workspace_info(self._repo_root, recent_workspaces)
            return await inspect_repo_info(self._repo_root, recent_workspaces, run_git)

    async def create_worktree(self, worktree_id: str, base_ref: str | None = None) -> WorktreeInfo:
        async with self._git_lock:
            if not await self._sync_toplevel():
                raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Invalid Git: {self._repo_root}")
            wt_path = self._worktree_dir(worktree_id)
            base_commit = await prepare_worktree_create(
                self._repo_root, worktree_id, base_ref, run_git
            )
            branch = f"harness/{worktree_id}"
            branch_created = False

            async def add() -> None:
                nonlocal branch_created
                await run_git(
                    self._repo_root, ("worktree", "add", "-b", branch, str(wt_path), base_commit)
                )
                branch_created = True
                await record_teardown_oid(self._repo_root, worktree_id, base_commit)

            try:
                await await_uninterruptible(add())
                grafted = await await_uninterruptible(
                    graft_worktree_env(self._repo_root, worktree_id, wt_path, base_commit)
                )
                await ensure_harness_excluded(self._repo_root, grafted)
            except BaseException as exc:
                if branch_created:
                    is_cancel = isinstance(exc, asyncio.CancelledError)
                    ctx = suppress(HarnessError, OSError) if is_cancel else nullcontext()
                    with ctx:
                        await await_uninterruptible(
                            self._rollback_create(worktree_id, wt_path, base_commit)
                        )
                raise
            return WorktreeInfo(
                worktree_id=worktree_id,
                branch=branch,
                worktree_path=str(wt_path),
                base_commit=base_commit,
                grafted_paths=grafted,
            )

    async def _rollback_create(self, worktree_id: str, wt_path: Path, oid: str) -> None:
        plan = await verify_teardown_ownership(self._repo_root, worktree_id, wt_path, run_git)
        if plan.expected_branch_oid != oid:
            raise HarnessError(
                ErrorCode.CONFLICT, "Created branch changed before rollback", HTTP_CONFLICT
            )
        await self._execute_teardown(worktree_id, wt_path, plan)

    async def _require_existing_wt(self, worktree_id: str) -> tuple[Path, str, frozenset[str]]:
        wt_path = self._worktree_dir(worktree_id)
        if not await asyncio.to_thread(os.path.lexists, wt_path):
            msg = f"Worktree not found: {worktree_id}"
            raise HarnessError(ErrorCode.NOT_FOUND, msg, HTTP_NOT_FOUND)
        await verify_active_worktree_dir(self._repo_root, worktree_id, wt_path, run_git)
        saved_base, grafted_set = await load_env_manifest(self._repo_root, worktree_id)
        if saved_base is None:
            _, wt_head, _ = await run_git(wt_path, ("rev-parse", "HEAD"))
            saved_base = wt_head.strip()
        return wt_path, saved_base, grafted_set

    async def _regraft_if_active(self, worktree_id: str, wt_path: Path, saved_base: str) -> None:
        with suppress(HarnessError, OSError):
            await verify_active_worktree_dir(self._repo_root, worktree_id, wt_path, run_git)
            await graft_worktree_env(self._repo_root, worktree_id, wt_path, saved_base)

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
                ref_res = await query_ref_state(
                    self._repo_root, f"refs/heads/harness/{worktree_id}", run_git
                )
                if ref_res.state != "present":
                    detail = ref_res.detail or f"Branch 'harness/{worktree_id}' is missing"
                    raise HarnessError(ErrorCode.CONFLICT, detail, HTTP_CONFLICT)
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
                    await await_uninterruptible(abort_merge_if_active(self._repo_root))
                    raise
                finally:
                    await await_uninterruptible(
                        self._regraft_if_active(worktree_id, wt_path, saved_base)
                    )

    async def remove_worktree(
        self, worktree_id: str, protected_ids: frozenset[str] = frozenset()
    ) -> bool:
        if worktree_id in protected_ids:
            msg = f"Worktree {worktree_id} has dependents"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
        async with self._git_lock:
            await self._sync_toplevel()
            wt_path = self._worktree_dir(worktree_id)
            scope = self._guard(worktree_id, "remove") if self._guard is not None else nullcontext()
            async with scope:
                plan = await verify_teardown_ownership(
                    self._repo_root, worktree_id, wt_path, run_git
                )
                if plan.foreign_branch:
                    return False
                await await_uninterruptible(self._execute_teardown(worktree_id, wt_path, plan))
                return True
