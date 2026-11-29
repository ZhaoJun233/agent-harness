"""嵌入式预览代理 Uvicorn 服务启停与底层 Socket/Client 资源回收辅助。"""

from __future__ import annotations

import asyncio
import socket
from contextlib import suppress

import httpx
import uvicorn

from models.errors import HTTP_INTERNAL_ERROR, ErrorCode, HarnessError

PROXY_STARTUP_TIMEOUT_SEC = 5.0


async def run_proxy_server(
    server: uvicorn.Server, sock: socket.socket, started_event: asyncio.Event
) -> None:
    # Run uvicorn's serve lifecycle without capture_signals() so embedded proxy servers
    # never overwrite the main backend process signal handlers.
    config = server.config
    if not config.loaded:
        config.load()
    server.lifespan = config.lifespan_class(config)
    await server.startup(sockets=[sock])
    if server.started:
        started_event.set()
    try:
        if not server.should_exit:
            await server.main_loop()
    finally:
        if server.started:
            await server.shutdown(sockets=[sock])


async def await_server_ready(started_event: asyncio.Event, task: asyncio.Task[None]) -> None:
    waiter = asyncio.create_task(started_event.wait())
    try:
        done, _ = await asyncio.wait(
            (waiter, task), timeout=PROXY_STARTUP_TIMEOUT_SEC, return_when=asyncio.FIRST_COMPLETED
        )
        if not started_event.is_set() or (task in done and task.done()):
            raise HarnessError(
                ErrorCode.INTERNAL_ERROR,
                "Preview proxy server failed to start",
                HTTP_INTERNAL_ERROR,
            )
    finally:
        waiter.cancel()
        with suppress(asyncio.CancelledError):
            await waiter


async def close_raw_resources(client: httpx.AsyncClient | None, sock: socket.socket | None) -> None:
    if client is not None:
        with suppress(Exception):
            await client.aclose()
    if sock is not None:
        with suppress(OSError):
            sock.close()
