"""工作区全局状态事件异步发布订阅总线。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Protocol, runtime_checkable

from models.ws import WorkspacesChangedEvent, WsEvent

EventListener = Callable[[str], Awaitable[None]]
PUBLISH_TIMEOUT_SEC = 2.0


@runtime_checkable
class EventPublisher(Protocol):
    async def publish(self, event: WsEvent) -> None: ...


class EventBus:
    def __init__(self) -> None:
        self._listeners: dict[int, EventListener] = {}
        self._next_id = 0

    def subscribe(self, listener: EventListener) -> Callable[[], None]:
        sub_id = self._next_id
        self._next_id += 1
        self._listeners[sub_id] = listener

        def _unsubscribe() -> None:
            self._listeners.pop(sub_id, None)

        return _unsubscribe

    async def _deliver(self, sub_id: int, listener: EventListener, payload: str) -> int | None:
        if sub_id not in self._listeners:
            return None
        try:
            async with asyncio.timeout(PUBLISH_TIMEOUT_SEC):
                await listener(payload)
        except asyncio.CancelledError:
            task = asyncio.current_task()
            if task is not None and task.cancelling() > 0:
                raise
            return sub_id
        except Exception:
            return sub_id
        return None

    async def publish(self, event: WsEvent) -> None:
        if not self._listeners:
            return
        serialized = event.model_dump_json()
        snapshot = list(self._listeners.items())
        stale = await asyncio.gather(
            *(self._deliver(sub_id, fn, serialized) for sub_id, fn in snapshot)
        )
        for sub_id in stale:
            if sub_id is not None:
                self._listeners.pop(sub_id, None)


class ScopedEventBus:
    def __init__(self, bus: EventPublisher, workspace_id: str) -> None:
        self._bus = bus
        self._workspace_id = workspace_id

    async def publish(self, event: WsEvent) -> None:
        if not isinstance(event, WorkspacesChangedEvent):
            event = event.model_copy(update={"workspace_id": self._workspace_id})
        await self._bus.publish(event)
