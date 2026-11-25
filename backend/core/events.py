"""工作区全局状态事件异步发布订阅总线。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

from models.requests import WsEvent

EventListener = Callable[[str], Awaitable[None]]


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

    async def publish(self, event: WsEvent) -> None:
        if not self._listeners:
            return
        serialized = event.model_dump_json()
        stale_ids: list[int] = []
        for sub_id, listener in list(self._listeners.items()):
            try:
                await listener(serialized)
            except Exception:
                stale_ids.append(sub_id)
        for sub_id in stale_ids:
            self._listeners.pop(sub_id, None)
