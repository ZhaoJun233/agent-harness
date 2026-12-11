"""Tie private CDP ports and capture lifetimes to the owning preview session."""

import asyncio
import socket
from collections.abc import Callable, Coroutine, Generator
from contextlib import contextmanager

from core.preview_security import validate_loopback_target
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError


@contextmanager
def capture_network(origin: str) -> Generator[tuple[str, ...], None, None]:
    # Chromium traffic outside this exact origin goes to a bound, non-listening local socket.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as guard:
        guard.bind(("127.0.0.1", 0))
        yield (
            f"--proxy-server=http://127.0.0.1:{guard.getsockname()[1]}",
            f"--proxy-bypass-list=<-loopback>;{origin}",
            "--disable-quic",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        )


class CaptureScope:
    def __init__(self, debugger_conflicts: Callable[[int], bool]) -> None:
        self._entries: dict[str, set[asyncio.Task[object]]] = {}
        self._debugger_conflicts = debugger_conflicts
        self._ports: set[int] = set()
        self._targets: dict[int, int] = {}

    @property
    def ports(self) -> frozenset[int]:
        return frozenset(self._ports)

    def reserve(self, port: int) -> Callable[[], None]:
        if self._debugger_conflicts(port):
            raise HarnessError(
                ErrorCode.CONFLICT, "Debugger port conflicts with an upstream", HTTP_CONFLICT
            )
        self._ports.add(port)
        return lambda: self._ports.discard(port)

    @contextmanager
    def target(self, port: int) -> Generator[None, None, None]:
        self._targets[port] = self._targets.get(port, 0) + 1
        try:
            yield
        finally:
            self._targets[port] -= 1
            if not self._targets[port]:
                del self._targets[port]

    def is_target(self, port: int) -> bool:
        return port in self._targets

    async def run[T](self, keys: tuple[str, ...], operation: Coroutine[object, object, T]) -> T:
        task = asyncio.create_task(operation)
        for key in keys:
            self._entries.setdefault(key, set()).add(task)
        try:
            return await task
        except asyncio.CancelledError:
            if any(task not in self._entries.get(key, ()) for key in keys):
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    "Workspace session is closing"
                    if keys[0] not in self._entries
                    else "Preview session is closing",
                    HTTP_CONFLICT,
                ) from None
            raise
        finally:
            for key in keys:
                if entries := self._entries.get(key):
                    entries.discard(task)
                    if not entries:
                        del self._entries[key]

    async def retire(self, key: str | None = None) -> None:
        keys = (key,) if key is not None else tuple(self._entries)
        tasks = {task for k in keys for task in self._entries.pop(k, ())}
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


def same_capture_origin(url: str, origin: str | None) -> bool:
    if not origin or url.lower().startswith(("data:", "about:blank")):
        return True
    try:
        return validate_loopback_target(url, frozenset()).origin == origin
    except (HarnessError, ValueError):
        return False
