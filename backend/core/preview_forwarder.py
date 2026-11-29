"""纯 ASGI 3.0 透明反向代理转发器（分端口 Token Cookie 鉴权、有界 HTML 注入与 WS 路由）。"""

from __future__ import annotations

import hmac
from collections.abc import Awaitable, Callable, Sequence

import httpx
from pydantic import BaseModel, ConfigDict

from core.preview_headers import (
    exceeds_declared_content_length,
    extract_charset,
    read_bounded_request_body,
    send_text_response,
)
from core.preview_security import (
    AUTH_COOKIE_NAME,
    FORBIDDEN_URL_CHAR_RE,
    inject_bridge_into_html,
    sanitize_proxy_headers,
)
from core.preview_ws_forwarder import (
    TOKEN_QUERY_PARAM,
    WS_POLICY_VIOLATION,
    ASGIReceive,
    ASGIScope,
    ASGISend,
    extract_cookie,
    extract_header,
    forward_preview_websocket,
    resolve_proxy_path,
    rewrite_upstream_headers,
    scope_headers,
    split_query_token,
)
from models.errors import HarnessError

ASGIApp = Callable[[ASGIScope, ASGIReceive, ASGISend], Awaitable[None]]

MAX_PROXY_BODY_BYTES = 32 * 1024 * 1024
HTTP_OK_MIN = 200
HTTP_OK_MAX = 300
HTTP_NO_CONTENT = 204
HTTP_REDIRECT_MIN = 300
HTTP_NOT_MODIFIED = 304
HTTP_REDIRECT_MAX = 400
HTTP_FOUND = 302
HTTP_FORBIDDEN = 403
HTTP_PAYLOAD_TOO_LARGE = 413
HTTP_BAD_GATEWAY = 502
NO_BODY_STATUSES = frozenset({HTTP_NO_CONTENT, HTTP_NOT_MODIFIED})


class ProxyServerConfig(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    upstream_origin: str
    upstream_host_header: str
    proxy_origin: str
    session_token: str
    bridge_script_tag: str
    client: httpx.AsyncClient
    auth_cookie_name: str = AUTH_COOKIE_NAME
    bridge_csp_hash: str = ""


async def _forward_html(
    resp: httpx.Response, send: ASGISend, config: ProxyServerConfig, content_type: str
) -> None:
    sanitized = sanitize_proxy_headers(
        resp.headers.multi_items(),
        config.upstream_origin,
        config.proxy_origin,
        body_rewritten=True,
        script_csp_hash=config.bridge_csp_hash or None,
    )
    if exceeds_declared_content_length(resp.headers.get("content-length"), MAX_PROXY_BODY_BYTES):
        await send_text_response(send, HTTP_BAD_GATEWAY, "Upstream HTML exceeds proxy limit")
        return
    buf = bytearray()
    async for chunk in resp.aiter_bytes():
        if len(buf) + len(chunk) > MAX_PROXY_BODY_BYTES:
            await send_text_response(send, HTTP_BAD_GATEWAY, "Upstream HTML exceeds proxy limit")
            return
        buf.extend(chunk)
    injected = inject_bridge_into_html(
        bytes(buf), extract_charset(content_type), config.bridge_script_tag
    )
    headers = [*sanitized.headers, (b"content-length", str(len(injected)).encode("ascii"))]
    await send({"type": "http.response.start", "status": resp.status_code, "headers": headers})
    await send({"type": "http.response.body", "body": injected, "more_body": False})


async def _forward_stream(
    method: str, resp: httpx.Response, send: ASGISend, config: ProxyServerConfig
) -> None:
    if exceeds_declared_content_length(resp.headers.get("content-length"), MAX_PROXY_BODY_BYTES):
        await send_text_response(send, HTTP_BAD_GATEWAY, "Upstream response exceeds proxy limit")
        return
    sanitized = sanitize_proxy_headers(
        resp.headers.multi_items(),
        config.upstream_origin,
        config.proxy_origin,
        body_rewritten=False,
    )
    if HTTP_REDIRECT_MIN <= resp.status_code < HTTP_REDIRECT_MAX and sanitized.blocked_redirect:
        await send_text_response(send, HTTP_FORBIDDEN, "External redirect blocked by preview proxy")
        return
    await send(
        {"type": "http.response.start", "status": resp.status_code, "headers": sanitized.headers}
    )
    if method == "HEAD" or resp.status_code in NO_BODY_STATUSES:
        await send({"type": "http.response.body", "body": b"", "more_body": False})
        return
    total = 0
    async for chunk in resp.aiter_raw():
        total += len(chunk)
        if total > MAX_PROXY_BODY_BYTES:
            break
        await send({"type": "http.response.body", "body": chunk, "more_body": True})
    await send({"type": "http.response.body", "body": b"", "more_body": False})


async def _handle_token_redirect(
    send: ASGISend, safe_path: str, clean_qs: str, config: ProxyServerConfig
) -> None:
    if clean_qs and FORBIDDEN_URL_CHAR_RE.search(clean_qs):
        await send_text_response(send, HTTP_FORBIDDEN, "Invalid query string in preview redirect")
        return
    location = f"{safe_path}?{clean_qs}" if clean_qs else safe_path
    cookie = f"{config.auth_cookie_name}={config.session_token}; Path=/; HttpOnly; SameSite=Lax"
    await send_text_response(
        send,
        HTTP_FOUND,
        "",
        (
            (b"location", location.encode("latin-1")),
            (b"set-cookie", cookie.encode("latin-1")),
            (b"cache-control", b"no-store"),
        ),
    )


async def _proxy_http_upstream(
    method: str,
    upstream_url: str,
    fwd_headers: Sequence[tuple[str, str]],
    req_body: bytes,
    send_and_cfg: tuple[ASGISend, ProxyServerConfig],
) -> None:
    send, config = send_and_cfg
    try:
        async with config.client.stream(
            method, upstream_url, headers=fwd_headers, content=req_body
        ) as resp:
            ctype = resp.headers.get("content-type", "")
            is_html = ctype.split(";", 1)[0].strip().lower() == "text/html"
            injectable = (
                is_html
                and method != "HEAD"
                and HTTP_OK_MIN <= resp.status_code < HTTP_OK_MAX
                and resp.status_code != HTTP_NO_CONTENT
            )
            if injectable:
                await _forward_html(resp, send, config, ctype)
            else:
                await _forward_stream(method, resp, send, config)
    except httpx.HTTPError as exc:
        await send_text_response(send, HTTP_BAD_GATEWAY, f"Upstream preview error: {exc}")


async def _handle_http(
    scope: ASGIScope, receive: ASGIReceive, send: ASGISend, config: ProxyServerConfig
) -> None:
    try:
        safe_path = resolve_proxy_path(scope)
    except HarnessError:
        await send_text_response(send, HTTP_FORBIDDEN, "Invalid request path")
        return
    headers = scope_headers(scope)
    raw_qs = scope.get("query_string")
    token_param, clean_qs = split_query_token(raw_qs if isinstance(raw_qs, bytes) else b"")
    if token_param is not None:
        if not hmac.compare_digest(token_param, config.session_token):
            await send_text_response(send, HTTP_FORBIDDEN, "Invalid preview token")
            return
        await _handle_token_redirect(send, safe_path, clean_qs, config)
        return
    cookie_token = extract_cookie(headers, config.auth_cookie_name)
    if cookie_token is None or not hmac.compare_digest(cookie_token, config.session_token):
        await send_text_response(send, HTTP_FORBIDDEN, "Preview session authentication required")
        return
    req_body = await read_bounded_request_body(receive, MAX_PROXY_BODY_BYTES)
    if req_body is None:
        await send_text_response(send, HTTP_PAYLOAD_TOO_LARGE, "Request body exceeds proxy limit")
        return
    method = str(scope.get("method") or "GET").upper()
    upstream_url = f"{config.upstream_origin}{safe_path}" + (f"?{clean_qs}" if clean_qs else "")
    origins = (config.upstream_origin, config.proxy_origin, config.upstream_host_header)
    fwd_headers, _ = rewrite_upstream_headers(headers, origins, for_ws=False)
    await _proxy_http_upstream(method, upstream_url, fwd_headers, req_body, (send, config))


async def _handle_websocket(
    scope: ASGIScope, receive: ASGIReceive, send: ASGISend, config: ProxyServerConfig
) -> None:
    headers = scope_headers(scope)
    raw_qs = scope.get("query_string")
    token_param, clean_qs = split_query_token(raw_qs if isinstance(raw_qs, bytes) else b"")
    cookie_token = extract_cookie(headers, config.auth_cookie_name)
    auth_token = cookie_token if cookie_token is not None else token_param
    origin_ok = extract_header(headers, "origin") == config.proxy_origin
    token_ok = auth_token is not None and hmac.compare_digest(auth_token, config.session_token)
    try:
        safe_path = resolve_proxy_path(scope) if (origin_ok and token_ok) else None
    except HarnessError:
        safe_path = None
    if safe_path is None:
        await receive()
        await send({"type": "websocket.close", "code": WS_POLICY_VIOLATION, "reason": "Forbidden"})
        return
    ws_origin_base = "ws://" + config.upstream_origin.removeprefix("http://")
    ws_url = f"{ws_origin_base}{safe_path}" + (f"?{clean_qs}" if clean_qs else "")
    origins = (config.upstream_origin, config.proxy_origin, config.upstream_host_header)
    fwd_headers, ws_origin = rewrite_upstream_headers(headers, origins, for_ws=True)
    ws_params = (ws_url, fwd_headers, ws_origin, MAX_PROXY_BODY_BYTES)
    await forward_preview_websocket(scope, receive, send, ws_params)


def build_proxy_asgi_app(config: ProxyServerConfig) -> ASGIApp:
    async def _app(scope: ASGIScope, receive: ASGIReceive, send: ASGISend) -> None:
        scope_type = scope.get("type")
        if scope_type == "http":
            await _handle_http(scope, receive, send, config)
        elif scope_type == "websocket":
            await _handle_websocket(scope, receive, send, config)

    return _app


__all__ = (
    "ASGIApp",
    "MAX_PROXY_BODY_BYTES",
    "ProxyServerConfig",
    "TOKEN_QUERY_PARAM",
    "build_proxy_asgi_app",
)
