"""内置浏览器预览代理会话管理器（每会话独立回环临时端口，自动生命周期回收）。"""

from __future__ import annotations

import asyncio
import secrets
import socket
from contextlib import suppress
from datetime import UTC, datetime
from urllib.parse import quote, urlsplit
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
    FORBIDDEN_URL_CHAR_RE,
    PROD_PREVIEW_PARENT_ORIGINS,
    ParsedTarget,
    bind_ephemeral_loopback,
    build_proxy_url,
    validate_loopback_target,
)
from core.preview_server import await_server_ready, close_raw_resources, run_proxy_server
from core.preview_ws_forwarder import split_query_token
from core.runtime_guard import await_uninterruptible
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.preview import ClosePreviewSessionResponse, PreviewSessionInfo

MAX_PREVIEW_SESSIONS = 4
PROXY_SHUTDOWN_TIMEOUT_SEC = 3.0
PROXY_CONNECT_TIMEOUT_SEC = 10.0
PROXY_WRITE_TIMEOUT_SEC = 30.0
PROXY_POOL_TIMEOUT_SEC = 10.0
PROXY_GRACEFUL_SHUTDOWN_SEC = 1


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
        self.auth_token: str = ""
        self.sock: socket.socket | None = None
        self.client: httpx.AsyncClient | None = None


class PreviewProxyManager:
    def __init__(
        self,
        api_port: int = DEFAULT_PORT,
        allowed_parent_origins: tuple[str, ...] = PROD_PREVIEW_PARENT_ORIGINS,
    ) -> None:
        self._api_port, self._allowed_parent_origins = api_port, allowed_parent_origins
        self._sessions: dict[str, _ProxySessionRecord] = {}
        self._lock = asyncio.Lock()
        self._cdp_semaphore = asyncio.Semaphore(1)
        self._closed = False

    @property
    def blocked_ports(self) -> frozenset[int]:
        return frozenset({self._api_port, *(rec.proxy_port for rec in self._sessions.values())})

    @property
    def cdp_semaphore(self) -> asyncio.Semaphore:
        return self._cdp_semaphore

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
            await close_raw_resources(rec.client, rec.sock)

    async def _start_record(self, ws_id: str, parsed: ParsedTarget) -> _ProxySessionRecord:
        sock = bind_ephemeral_loopback()
        client: httpx.AsyncClient | None = None
        rec: _ProxySessionRecord | None = None
        try:
            proxy_port = int(sock.getsockname()[1])
            proxy_origin = f"http://{DEFAULT_HOST}:{proxy_port}"
            auth_token, bridge_token = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            timeout = httpx.Timeout(
                connect=PROXY_CONNECT_TIMEOUT_SEC,
                read=None,
                write=PROXY_WRITE_TIMEOUT_SEC,
                pool=PROXY_POOL_TIMEOUT_SEC,
            )
            client = httpx.AsyncClient(follow_redirects=False, timeout=timeout, trust_env=False)
            bridge_js = build_design_mode_bridge_js(bridge_token, self._allowed_parent_origins)
            cfg = ProxyServerConfig(
                upstream_origin=parsed.origin,
                upstream_host_header=f"{parsed.connect_host}:{parsed.port}",
                proxy_origin=proxy_origin,
                session_token=auth_token,
                bridge_script_tag=build_bridge_script_tag(
                    bridge_token, self._allowed_parent_origins
                ),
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
            task = asyncio.create_task(run_proxy_server(server, sock, started))
            proxy_url = build_proxy_url(
                proxy_origin, parsed.path_and_query, TOKEN_QUERY_PARAM, auth_token
            )
            info = PreviewSessionInfo(
                session_id=f"prv-{uuid4().hex[:12]}",
                workspace_id=ws_id,
                target_url=parsed.normalized_url,
                proxy_origin=proxy_origin,
                proxy_url=proxy_url,
                session_token=bridge_token,
                created_at=datetime.now(UTC).isoformat(),
            )
            rec = _ProxySessionRecord(info, parsed.origin, server, task)
            rec.auth_token, rec.sock, rec.client = auth_token, sock, client
            await await_server_ready(started, task)
            return rec
        except BaseException:
            cleanup = (
                self._stop_record(rec) if rec is not None else close_raw_resources(client, sock)
            )
            await await_uninterruptible(cleanup)
            raise

    def list_sessions(self, ws_id: str) -> list[PreviewSessionInfo]:
        return [
            r.info
            for r in self._sessions.values()
            if r.info.workspace_id == ws_id and not r.task.done()
        ]

    async def create_session(self, ws_id: str, target_url: str) -> PreviewSessionInfo:
        async with self._lock:
            if self._closed:
                raise HarnessError(
                    ErrorCode.CONFLICT, "Preview proxy manager is closed", HTTP_CONFLICT
                )
            for sid in [sid for sid, rec in self._sessions.items() if rec.task.done()]:
                await self._stop_record(self._sessions.pop(sid))
            parsed = validate_loopback_target(target_url, self.blocked_ports)
            for rec in self._sessions.values():
                if rec.info.workspace_id == ws_id and rec.target_origin == parsed.origin:
                    url = build_proxy_url(
                        rec.info.proxy_origin,
                        parsed.path_and_query,
                        TOKEN_QUERY_PARAM,
                        rec.auth_token,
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

    async def _close_filtered(self, ws_id: str | None, mark_closed: bool = False) -> None:
        async with self._lock:
            if mark_closed:
                self._closed = True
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
        await self._close_filtered(None, mark_closed=True)


def resolve_capture_target_url(
    manager: PreviewProxyManager, ws_id: str, session_id: str | None, page_url: str
) -> str:
    candidate = page_url
    if session_id is not None and not FORBIDDEN_URL_CHAR_RE.search(page_url):
        match = next((s for s in manager.list_sessions(ws_id) if s.session_id == session_id), None)
        if match is not None:
            parsed = urlsplit(page_url)
            if (
                parsed.scheme.lower() == "http"
                and f"http://{parsed.netloc}".lower() == match.proxy_origin
            ):
                t_parts = urlsplit(match.target_url)
                target_origin = f"{t_parts.scheme}://{t_parts.netloc}"
                encoded_qs = quote(parsed.query, safe="=&/?:@!$'()*+,;=-._~%").encode("ascii")
                _, clean_qs = split_query_token(encoded_qs)
                path = parsed.path or "/"
                candidate = (
                    f"{target_origin}{path}?{clean_qs}" if clean_qs else f"{target_origin}{path}"
                )
    return validate_loopback_target(candidate, manager.blocked_ports).normalized_url
