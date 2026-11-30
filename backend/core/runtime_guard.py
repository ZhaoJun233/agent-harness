"""工作区热切与停机期间的在途请求排空栅栏。"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator, Callable, Coroutine
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Protocol

from core.events import EventPublisher
from core.policy import PolicyProxy
from core.recent_store import merge_recent_workspaces
from core.terminal_hub import TerminalHub
from core.worktree import WorktreeManager
from core.worktree_service import (
    BundleBuildSpec,
    WorkspaceBundle,
    build_workspace_bundle,
)
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import TaskPatch
from models.schemas import TaskStatus, WorkspaceInfo
from models.ws import TaskUpdatedEvent

MAX_RECENT_WORKSPACES = 8


class _StoppableOrch(Protocol):
    async def stop_orchestrator(self, close: bool = False) -> object: ...


class _ClearablePolicy(Protocol):
    async def clear_scope(
        self, task_id: str | None = None, agent_id: str | None = None, close: bool = False
    ) -> None: ...


class _PublishableEvents(Protocol):
    async def publish(self, event: TaskUpdatedEvent) -> None: ...


class _ClosableStack(Protocol):
    async def aclose(self) -> None: ...


def merge_recent_snapshot(active: str, items: list[str], current: list[str]) -> list[str]:
    return merge_recent_workspaces(active, items, current, MAX_RECENT_WORKSPACES)


async def build_runtime_bundle(
    effective_root: Path,
    api_port: int,
    core_deps: tuple[EventPublisher, TerminalHub, PolicyProxy],
    recent_callbacks: tuple[tuple[str, ...], Callable[[], list[str]]],
    publish_workspace: Callable[[WorktreeManager, WorkspaceInfo], Coroutine[object, object, None]],
) -> WorkspaceBundle:
    events, hub, policy = core_deps
    recent_snapshot, get_recent = recent_callbacks
    spec = BundleBuildSpec(
        effective_root=effective_root,
        api_port=api_port,
        events=events,
        hub=hub,
        policy=policy,
        recent_snapshot=recent_snapshot,
        get_recent=get_recent,
        publish_workspace=publish_workspace,
    )
    return await build_workspace_bundle(spec)


async def sync_task_approval_state(
    db: BlackboardDB | None,
    events: _PublishableEvents,
    task_id: str | None,
    waiting: bool,
) -> None:
    if task_id is None or db is None:
        return
    expected = TaskStatus.RUNNING if waiting else TaskStatus.WAITING_APPROVAL
    target = TaskStatus.WAITING_APPROVAL if waiting else TaskStatus.RUNNING
    try:
        updated = await db.update_task(task_id, TaskPatch(status=target), expected)
        await events.publish(TaskUpdatedEvent(payload=updated))
    except HarnessError:
        return


async def _run_cleanup_step(
    coro: Coroutine[object, object, object],
    cancelled: list[asyncio.CancelledError],
) -> None:
    try:
        await await_uninterruptible(coro)
    except asyncio.CancelledError as exc:
        cancelled.append(exc)


async def drain_and_close_components(
    gate: RequestDrainGate,
    orch: _StoppableOrch | None,
    policy: _ClearablePolicy,
    clear_hub: Callable[[], object],
    stack: _ClosableStack | None,
) -> None:
    gate.begin_drain()
    cancelled: list[asyncio.CancelledError] = []
    try:
        try:
            await _run_cleanup_step(gate.wait_drained(), cancelled)
        finally:
            try:
                if orch is not None:
                    await _run_cleanup_step(orch.stop_orchestrator(close=True), cancelled)
            finally:
                try:
                    await _run_cleanup_step(policy.clear_scope(), cancelled)
                finally:
                    clear_hub()
    finally:
        if stack is not None:
            await _run_cleanup_step(stack.aclose(), cancelled)
    if cancelled:
        raise cancelled[-1]


async def await_uninterruptible[T](coro: Coroutine[object, object, T]) -> T:
    task = asyncio.create_task(coro)
    cancelled: asyncio.CancelledError | None = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            cancelled = exc
    result = task.result()
    if cancelled is not None:
        raise cancelled
    return result


class RequestDrainGate:
    def __init__(self) -> None:
        self._active = 0
        self._draining = False
        self._idle_event = asyncio.Event()
        self._idle_event.set()

    @property
    def active_count(self) -> int:
        return self._active

    @property
    def is_draining(self) -> bool:
        return self._draining

    def begin_drain(self) -> None:
        self._draining = True

    def end_drain(self) -> None:
        self._draining = False

    @asynccontextmanager
    async def track(self) -> AsyncGenerator[None, None]:
        if self._draining:
            raise HarnessError(ErrorCode.CONFLICT, "Workspace operation in progress", HTTP_CONFLICT)
        self._active += 1
        self._idle_event.clear()
        try:
            yield
        finally:
            self._active = max(0, self._active - 1)
            if self._active == 0:
                self._idle_event.set()

    async def wait_drained(self, timeout_sec: float = 2.0) -> bool:
        if self._active <= 0:
            return True
        try:
            async with asyncio.timeout(timeout_sec):
                await self._idle_event.wait()
            return True
        except TimeoutError:
            return False
