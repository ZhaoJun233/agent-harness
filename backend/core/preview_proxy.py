"""内置浏览器预览代理会话管理器（每会话独立回环临时端口，自动生命周期回收）。"""

from __future__ import annotations

import asyncio
import secrets
import socket
from contextlib import suppress
from datetime import UTC, datetime
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import uvicorn

from core.local_endpoint import DEFAULT_HOST, DEFAULT_PORT
from core.preview_bridge_js import (
    build_bridge_script_hash,
    build_bridge_script_tag,
    build_design_mode_bridge_js,
)
from core.preview_forwarder import TOKEN_QUERY_PARAM, ProxyServerConfig, build_proxy_asgi_app
from core.preview_security import (
    AUTH_COOKIE_NAME,
    PROD_PREVIEW_PARENT_ORIGINS,
    ParsedTarget,
    bind_ephemeral_loopback,
    build_proxy_url,
    validate_loopback_target,
)
from models.errors import (
    HTTP_CONFLICT,
    HTTP_INTERNAL_ERROR,
    HTTP_NOT_FOUND,
    ErrorCode,
    HarnessError,
)
from models.preview import ClosePreviewSessionResponse, PreviewSessionInfo

MAX_PREVIEW_SESSIONS = 4
PROXY_STARTUP_TIMEOUT_SEC = 5.0
PROXY_SHUTDOWN_TIMEOUT_SEC = 3.0
PROXY_HTTP_TIMEOUT_SEC = 30.0
PROXY_GRACEFUL_SHUTDOWN_SEC = 1


async def _run_proxy_server(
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


async def _await_server_ready(started_event: asyncio.Event, task: asyncio.Task[None]) -> None:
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


class _ProxySessionRecord:
    def __init__(
        self,
        info: PreviewSessionInfo,
        target_origin: str,
        server: uvicorn.Server,
        task: asyncio.Task[None],
    ) -> None:
        self.info, self.target_origin = info, target_origin
        self.proxy_port = int(urlsplit(info.proxy_origin).port or 0)
        self.server, self.task = server, task
        self.sock: socket.socket | None = None
        self.client: httpx.AsyncClient | None = None


async def _close_raw_resources(
    client: httpx.AsyncClient | None, sock: socket.socket | None
) -> None:
    if client is not None:
        with suppress(Exception):
            await client.aclose()
    if sock is not None:
        with suppress(OSError):
            sock.close()


class PreviewProxyManager:
    def __init__(
        self,
        api_port: int = DEFAULT_PORT,
        allowed_parent_origins: tuple[str, ...] = PROD_PREVIEW_PARENT_ORIGINS,
    ) -> None:
        self._api_port, self._allowed_parent_origins = api_port, allowed_parent_origins
        self._sessions: dict[str, _ProxySessionRecord] = {}
        self._lock = asyncio.Lock()

    @property
    def blocked_ports(self) -> frozenset[int]:
        return frozenset({self._api_port, *(rec.proxy_port for rec in self._sessions.values())})

    async def _stop_record(self, rec: _ProxySessionRecord) -> None:
        rec.server.should_exit = True
        try:
            with suppress(Exception):
                try:
                    await asyncio.wait_for(rec.task, timeout=PROXY_SHUTDOWN_TIMEOUT_SEC)
                except TimeoutError:
                    rec.server.force_exit = True
                    rec.task.cancel()
                    with suppress(Exception, asyncio.CancelledError):
                        await rec.task
        finally:
            await _close_raw_resources(rec.client, rec.sock)

    async def _start_record(self, ws_id: str, parsed: ParsedTarget) -> _ProxySessionRecord:
        sock = bind_ephemeral_loopback()
        client: httpx.AsyncClient | None = None
        rec: _ProxySessionRecord | None = None
        try:
            proxy_port = int(sock.getsockname()[1])
            proxy_origin, token = f"http://{DEFAULT_HOST}:{proxy_port}", secrets.token_urlsafe(32)
            client = httpx.AsyncClient(
                follow_redirects=False, timeout=PROXY_HTTP_TIMEOUT_SEC, trust_env=False
            )
            bridge_js = build_design_mode_bridge_js(token, self._allowed_parent_origins)
            cfg = ProxyServerConfig(
                upstream_origin=parsed.origin,
                upstream_host_header=f"{parsed.connect_host}:{parsed.port}",
                proxy_origin=proxy_origin,
                session_token=token,
                bridge_script_tag=build_bridge_script_tag(token, self._allowed_parent_origins),
                client=client,
                auth_cookie_name=f"{AUTH_COOKIE_NAME}_{proxy_port}",
                bridge_csp_hash=build_bridge_script_hash(bridge_js),
            )
            uv = uvicorn.Config(
                build_proxy_asgi_app(cfg),
                host=DEFAULT_HOST,
                port=proxy_port,
                log_level="warning",
                access_log=False,
                ws="websockets-sansio",
                lifespan="off",
                timeout_graceful_shutdown=PROXY_GRACEFUL_SHUTDOWN_SEC,
            )
            server, started = uvicorn.Server(uv), asyncio.Event()
            task = asyncio.create_task(_run_proxy_server(server, sock, started))
            info = PreviewSessionInfo(
                session_id=f"prv-{uuid4().hex[:12]}",
                workspace_id=ws_id,
                target_url=parsed.normalized_url,
                proxy_origin=proxy_origin,
                proxy_url=build_proxy_url(
                    proxy_origin, parsed.path_and_query, TOKEN_QUERY_PARAM, token
                ),
                session_token=token,
                created_at=datetime.now(UTC).isoformat(),
            )
            rec = _ProxySessionRecord(info, parsed.origin, server, task)
            rec.sock, rec.client = sock, client
            await _await_server_ready(started, task)
            return rec
        except BaseException:
            if rec is not None:
                await self._stop_record(rec)
            else:
                await _close_raw_resources(client, sock)
            raise

    def list_sessions(self, ws_id: str) -> list[PreviewSessionInfo]:
        return [
            r.info
            for r in self._sessions.values()
            if r.info.workspace_id == ws_id and not r.task.done()
        ]

    async def create_session(self, ws_id: str, target_url: str) -> PreviewSessionInfo:
        async with self._lock:
            for sid in [sid for sid, rec in self._sessions.items() if rec.task.done()]:
                await self._stop_record(self._sessions.pop(sid))
            parsed = validate_loopback_target(target_url, self.blocked_ports)
            for rec in self._sessions.values():
                if rec.info.workspace_id == ws_id and rec.target_origin == parsed.origin:
                    url = build_proxy_url(
                        rec.info.proxy_origin,
                        parsed.path_and_query,
                        TOKEN_QUERY_PARAM,
                        rec.info.session_token,
                    )
                    rec.info = rec.info.model_copy(
                        update={"target_url": parsed.normalized_url, "proxy_url": url}
                    )
                    return rec.info
            if len(self._sessions) >= MAX_PREVIEW_SESSIONS:
                msg = f"Maximum preview sessions ({MAX_PREVIEW_SESSIONS}) reached"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            rec = await self._start_record(ws_id, parsed)
            self._sessions[rec.info.session_id] = rec
            return rec.info

    async def close_session(self, ws_id: str, session_id: str) -> ClosePreviewSessionResponse:
        async with self._lock:
            rec = self._sessions.get(session_id)
            if rec is None or rec.info.workspace_id != ws_id:
                raise HarnessError(
                    ErrorCode.NOT_FOUND, f"Preview session not found: {session_id}", HTTP_NOT_FOUND
                )
            self._sessions.pop(session_id, None)
        await self._stop_record(rec)
        return ClosePreviewSessionResponse(session_id=session_id, closed=True)

    async def _close_filtered(self, ws_id: str | None) -> None:
        async with self._lock:
            to_close = [
                self._sessions.pop(sid)
                for sid, r in list(self._sessions.items())
                if ws_id is None or r.info.workspace_id == ws_id
            ]
        if to_close:
            await asyncio.gather(*(self._stop_record(rec) for rec in to_close))

    async def close_workspace_sessions(self, ws_id: str) -> None:
        await self._close_filtered(ws_id)

    async def shutdown(self) -> None:
        await self._close_filtered(None)
