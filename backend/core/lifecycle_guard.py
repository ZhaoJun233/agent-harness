"""任务依赖登记与隔离区销毁临界区互斥协调器。"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator, Callable, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from core.exec_gate import collect_protected_worktrees
from core.slot_registry import SlotRegistry
from core.worktree_guards import validate_parent_inheritable
from db.blackboard import ACTIVE_STATUSES, BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import CreateTaskRequest
from models.schemas import TaskSpec, TaskStatus, normalize_id_key


class TaskLifecycleMutex:
    def __init__(
        self,
        db: BlackboardDB,
        repo_root_getter: Callable[[], Path],
        slots: SlotRegistry | None = None,
        get_active_worktrees: Callable[[], frozenset[str]] | None = None,
    ) -> None:
        self._db = db
        self._repo_root_getter = repo_root_getter
        self._slots = slots
        self._get_active_worktrees = get_active_worktrees
        self._lock = asyncio.Lock()
        self._pending_deletes: set[str] = set()
        self._committed_deletes: set[str] = set()
        self._removing_counts: dict[str, int] = {}
        self._scoped_worktrees: set[str] = set()
        self._retrying_worktrees: dict[str, asyncio.Task[object] | None] = {}
        self._merging_worktrees: set[str] = set()

    def _inc_removing(self, worktree_id: str) -> None:
        key = normalize_id_key(worktree_id)
        self._removing_counts[key] = self._removing_counts.get(key, 0) + 1

    def _dec_removing(self, worktree_id: str) -> None:
        key = normalize_id_key(worktree_id)
        next_count = self._removing_counts.get(key, 0) - 1
        if next_count <= 0:
            self._removing_counts.pop(key, None)
        else:
            self._removing_counts[key] = next_count

    @property
    def active_worktree_ids(self) -> frozenset[str]:
        slot_ids: frozenset[str] = (
            self._slots.active_worktree_ids if self._slots is not None else frozenset()
        )
        extra: frozenset[str] = (
            self._get_active_worktrees() if self._get_active_worktrees is not None else frozenset()
        )
        return frozenset(normalize_id_key(wid) for wid in (slot_ids | extra))

    async def create_task_locked(self, req: CreateTaskRequest) -> TaskSpec:
        async with self._lock:
            for dep_id in req.depends_on:
                if dep_id in self._committed_deletes:
                    raise HarnessError(
                        ErrorCode.CONFLICT,
                        f"Parent task '{dep_id}' is being deleted",
                        HTTP_CONFLICT,
                    )
            if req.depends_on:
                by_id = {t.task_id: t for t in await self._db.list_tasks()}
                repo_root = self._repo_root_getter()
                for dep_id in req.depends_on:
                    parent = by_id.get(dep_id)
                    if parent is None or parent.status != TaskStatus.COMPLETED:
                        continue
                    snap_ref = await validate_parent_inheritable(repo_root, parent)
                    if (
                        snap_ref is not None
                        and not snap_ref.merged_into_head
                        and parent.worktree_id
                        and normalize_id_key(parent.worktree_id) in self._removing_counts
                    ):
                        raise HarnessError(
                            ErrorCode.CONFLICT,
                            f"Parent worktree '{parent.worktree_id}' is being removed",
                            HTTP_CONFLICT,
                        )
            return await self._db.create_task(req)

    def _assert_not_busy(self, worktree_id: str, all_tasks: Sequence[TaskSpec]) -> None:
        wt_key = normalize_id_key(worktree_id)
        busy = (
            {
                normalize_id_key(t.worktree_id)
                for t in all_tasks
                if t.status in ACTIVE_STATUSES and t.worktree_id
            }
            | self.active_worktree_ids
            | self._merging_worktrees
        )
        if wt_key in busy:
            raise HarnessError(
                ErrorCode.CONFLICT,
                f"Cannot operate on active worktree: {worktree_id}",
                HTTP_CONFLICT,
            )

    async def _verify_remove_allowed(
        self, worktree_id: str, wt_key: str, all_tasks: Sequence[TaskSpec]
    ) -> list[str]:
        matching_deletes = [
            t.task_id
            for t in all_tasks
            if t.task_id in self._pending_deletes
            and wt_key in {normalize_id_key(t.task_id), normalize_id_key(t.worktree_id or "")}
        ]
        for task_id in matching_deletes:
            dep_child = next(
                (
                    c.task_id
                    for c in all_tasks
                    if c.status != TaskStatus.COMPLETED and task_id in c.depends_on
                ),
                None,
            )
            if dep_child is not None:
                msg = f"Task {task_id} is required by unfinished task {dep_child}"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
        retrying_owner = self._retrying_worktrees.get(wt_key)
        current_task = asyncio.current_task()
        if retrying_owner is not None and retrying_owner is not current_task:
            msg = f"Worktree {worktree_id} is currently being retried"
            raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
        if retrying_owner is None:
            protected = {
                normalize_id_key(pid)
                for pid in await collect_protected_worktrees(self._repo_root_getter(), all_tasks)
            }
            if wt_key in protected:
                msg = f"Worktree {worktree_id} has unfinished dependents"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
        return matching_deletes

    @asynccontextmanager
    async def guard_scope(
        self, worktree_id: str, action: Literal["merge", "remove"]
    ) -> AsyncGenerator[None, None]:
        wt_key = normalize_id_key(worktree_id)
        all_tasks = await self._db.list_tasks()
        self._assert_not_busy(worktree_id, all_tasks)
        if action == "merge":
            if wt_key in self._scoped_worktrees:
                msg = f"Worktree {worktree_id} is being removed"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            self._merging_worktrees.add(wt_key)
            try:
                yield
            finally:
                self._merging_worktrees.discard(wt_key)
            return
        async with self._lock:
            all_tasks = await self._db.list_tasks()
            self._assert_not_busy(worktree_id, all_tasks)
            matching_deletes = await self._verify_remove_allowed(worktree_id, wt_key, all_tasks)
            self._inc_removing(worktree_id)
            self._committed_deletes.update(matching_deletes)
        try:
            yield
        finally:
            self._dec_removing(worktree_id)

    @asynccontextmanager
    async def delete_scope(
        self, task_id: str, worktree_id: str | None
    ) -> AsyncGenerator[None, None]:
        async with self._lock:
            all_tasks = await self._db.list_tasks()
            dep_child = next(
                (
                    t.task_id
                    for t in all_tasks
                    if t.status != TaskStatus.COMPLETED and task_id in t.depends_on
                ),
                None,
            )
            if dep_child is not None:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Task {task_id} is required by unfinished task {dep_child}",
                    HTTP_CONFLICT,
                )
            if worktree_id:
                self._pending_deletes.add(task_id)
            else:
                self._committed_deletes.add(task_id)
        try:
            yield
        finally:
            self._pending_deletes.discard(task_id)
            self._committed_deletes.discard(task_id)

    @asynccontextmanager
    async def worktree_scope(
        self, worktree_id: str, retrying: bool = False
    ) -> AsyncGenerator[None, None]:
        wt_key = normalize_id_key(worktree_id)
        async with self._lock:
            if wt_key in self._scoped_worktrees:
                msg = f"Worktree {worktree_id} operation already in progress"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            self._scoped_worktrees.add(wt_key)
            self._inc_removing(worktree_id)
            if retrying:
                self._retrying_worktrees[wt_key] = asyncio.current_task()
        try:
            yield
        finally:
            self._scoped_worktrees.discard(wt_key)
            self._dec_removing(worktree_id)
            if retrying:
                self._retrying_worktrees.pop(wt_key, None)
