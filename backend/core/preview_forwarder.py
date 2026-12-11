"""纯 ASGI 3.0 透明反向代理转发器（分端口 Token Cookie 鉴权、有界 HTML 注入与 WS 路由）。"""

from __future__ import annotations

import hmac
from collections.abc import Awaitable, Callable, Sequence
from contextlib import suppress
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict

from core import preview_headers as ph
from core import preview_security as ps
from core import preview_ws_forwarder as pws
from core.preview_ws_forwarder import TOKEN_QUERY_PARAM as TOKEN_QUERY_PARAM
from models.errors import HarnessError

ASGIApp = Callable[[pws.ASGIScope, pws.ASGIReceive, pws.ASGISend], Awaitable[None]]
RawHdr = tuple[bytes, bytes]
ProxyCtx = tuple["ProxyServerConfig", list[bool]]
MAX_PROXY_BODY_BYTES, AUTH_COOKIE_MAX_AGE_SEC = 32 * 1024 * 1024, 1800
HTTP_OK_MIN, HTTP_OK_MAX, HTTP_NO_CONTENT = 200, 300, 204
HTTP_REDIRECT_MIN, HTTP_NOT_MODIFIED, HTTP_REDIRECT_MAX = 300, 304, 400
HTTP_FORBIDDEN, HTTP_PAYLOAD_TOO_LARGE, HTTP_BAD_GATEWAY = 403, 413, 502
NO_BODY_STATUSES = frozenset({HTTP_NO_CONTENT, HTTP_NOT_MODIFIED})


class ProxyServerConfig(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    upstream_origin: str
    upstream_host_header: str
    proxy_origin: str
    session_token: str
    bridge_script_tag: str
    client: httpx.AsyncClient
    auth_cookie_name: str = ps.AUTH_COOKIE_NAME
    bridge_csp_hash: str = ""


def _tok_ok(val: str | None, expected: str) -> bool:
    return val is not None and hmac.compare_digest(val, expected)


def _auth_http(
    headers: Sequence[tuple[str, str]], tok: str | None, cfg: ProxyServerConfig, act: list[bool]
) -> tuple[bool, bool]:
    origins = [v for k, v in headers if k.lower() == "origin"]
    if origins and origins != [cfg.proxy_origin]:
        return False, False
    if tok is not None:
        if not hmac.compare_digest(tok, cfg.session_token):
            return False, False
        act[0] = True
        return True, True
    if _tok_ok(pws.extract_cookie(headers, cfg.auth_cookie_name), cfg.session_token):
        act[0] = True
        return True, False
    origin, ref = pws.extract_header(headers, "origin"), pws.extract_header(headers, "referer")
    same = (origin is None or origin == cfg.proxy_origin) and (
        ref is not None and (ref == cfg.proxy_origin or ref.startswith(f"{cfg.proxy_origin}/"))
    )
    return (act[0] and same), False


def _validate_http(
    scope: pws.ASGIScope, cfg: ProxyServerConfig, act: list[bool]
) -> tuple[str, str, list[tuple[str, str]], bool] | str:
    try:
        safe_path = pws.resolve_proxy_path(scope)
    except HarnessError:
        return "Invalid request path"
    headers = pws.scope_headers(scope)
    if [v for k, v in headers if k.lower() == "host"] != [urlsplit(cfg.proxy_origin).netloc]:
        return "Invalid preview host header"
    raw_qs = scope.get("query_string")
    tok, clean_qs = pws.split_query_token(raw_qs if isinstance(raw_qs, bytes) else b"")
    if clean_qs and ps.FORBIDDEN_URL_CHAR_RE.search(clean_qs):
        return "Invalid query string in preview request"
    allowed, via_token = _auth_http(headers, tok, cfg, act)
    return (safe_path, clean_qs, headers, via_token) if allowed else "Preview auth required"


async def _forward_html(
    resp: httpx.Response,
    send: pws.ASGISend,
    cfg: ProxyServerConfig,
    ctype: str,
    extra: tuple[RawHdr, ...],
) -> None:
    csp_hash = cfg.bridge_csp_hash or None
    sanitized = ps.sanitize_proxy_headers(
        resp.headers.multi_items(), cfg.upstream_origin, cfg.proxy_origin, True, csp_hash
    )
    buf = bytearray()
    async for chunk in resp.aiter_bytes():
        if len(buf) + len(chunk) > MAX_PROXY_BODY_BYTES:
            await ph.send_text_response(send, HTTP_BAD_GATEWAY, "Upstream HTML exceeds proxy limit")
            return
        buf.extend(chunk)
    injected = ps.inject_bridge_into_html(
        bytes(buf), ph.extract_charset(ctype), cfg.bridge_script_tag, csp_hash
    )
    hdrs = [*sanitized.headers, *extra, (b"content-length", str(len(injected)).encode("ascii"))]
    await send({"type": "http.response.start", "status": resp.status_code, "headers": hdrs})
    await send({"type": "http.response.body", "body": injected, "more_body": False})


async def _forward_stream(
    method: str,
    resp: httpx.Response,
    send: pws.ASGISend,
    cfg: ProxyServerConfig,
    ctx: tuple[bool, tuple[RawHdr, ...]],
) -> None:
    via_token, extra = ctx
    sanitized = ps.sanitize_proxy_headers(
        resp.headers.multi_items(), cfg.upstream_origin, cfg.proxy_origin, False
    )
    is_redir = HTTP_REDIRECT_MIN <= resp.status_code < HTTP_REDIRECT_MAX
    if is_redir and sanitized.blocked_redirect:
        await ph.send_text_response(send, HTTP_FORBIDDEN, "External redirect blocked")
        return
    tok = cfg.session_token
    hdrs: list[RawHdr] = [
        (k, ps.append_location_token(v.decode("latin-1"), TOKEN_QUERY_PARAM, tok).encode("latin-1"))
        if (is_redir and via_token and k == b"location")
        else (k, v)
        for k, v in sanitized.headers
    ]
    await send(
        {"type": "http.response.start", "status": resp.status_code, "headers": [*hdrs, *extra]}
    )
    if method == "HEAD" or resp.status_code in NO_BODY_STATUSES:
        await send({"type": "http.response.body", "body": b"", "more_body": False})
        return
    total = 0
    async for chunk in resp.aiter_raw():
        if total + len(chunk) > MAX_PROXY_BODY_BYTES:
            if (rem := MAX_PROXY_BODY_BYTES - total) > 0:
                await send({"type": "http.response.body", "body": chunk[:rem], "more_body": True})
            break
        total += len(chunk)
        await send({"type": "http.response.body", "body": chunk, "more_body": True})
    await send({"type": "http.response.body", "body": b"", "more_body": False})


async def _proxy_http_upstream(
    method: str,
    url: str,
    fwd_hdrs: Sequence[tuple[str, str]],
    body: bytes,
    ctx: tuple[pws.ASGISend, ProxyServerConfig, bool],
) -> None:
    send, cfg, via_token = ctx
    cookie_attrs = f"Path=/; HttpOnly; SameSite=Lax; Max-Age={AUTH_COOKIE_MAX_AGE_SEC}"
    ck = f"{cfg.auth_cookie_name}={cfg.session_token}; {cookie_attrs}"
    extra: tuple[RawHdr, ...] = ((b"set-cookie", ck.encode("latin-1")),) if via_token else ()
    started = False

    async def _tracked_send(msg: pws.ASGIMessage) -> None:
        nonlocal started
        started = started or msg.get("type") == "http.response.start"
        await send(msg)

    try:
        async with cfg.client.stream(method, url, headers=fwd_hdrs, content=body) as resp:
            if ph.exceeds_declared_content_length(
                resp.headers.get("content-length"), MAX_PROXY_BODY_BYTES
            ):
                await ph.send_text_response(send, HTTP_BAD_GATEWAY, "Upstream exceeds limit")
                return
            ctype = resp.headers.get("content-type", "")
            is_html = ctype.split(";", 1)[0].strip().lower() == "text/html"
            ok_html = is_html and method != "HEAD" and HTTP_OK_MIN <= resp.status_code < HTTP_OK_MAX
            if ok_html and resp.status_code != HTTP_NO_CONTENT:
                await _forward_html(resp, _tracked_send, cfg, ctype, extra)
            else:
                await _forward_stream(method, resp, _tracked_send, cfg, (via_token, extra))
    except httpx.HTTPError as exc:
        if not started:
            await ph.send_text_response(send, HTTP_BAD_GATEWAY, f"Upstream preview error: {exc}")
            return
        with suppress(Exception):
            await send({"type": "http.response.body", "body": b"", "more_body": False})


async def _handle_http(
    scope: pws.ASGIScope, receive: pws.ASGIReceive, send: pws.ASGISend, ctx: ProxyCtx
) -> None:
    cfg, act = ctx
    meta = _validate_http(scope, cfg, act)
    if isinstance(meta, str):
        await ph.send_text_response(send, HTTP_FORBIDDEN, meta)
        return
    req_body = await ph.read_bounded_request_body(receive, MAX_PROXY_BODY_BYTES)
    if req_body is None:
        await ph.send_text_response(send, HTTP_PAYLOAD_TOO_LARGE, "Request body exceeds limit")
        return
    safe_path, clean_qs, headers, via_token = meta
    method = str(scope.get("method") or "GET").upper()
    url = f"{cfg.upstream_origin}{safe_path}" + (f"?{clean_qs}" if clean_qs else "")
    origins = (cfg.upstream_origin, cfg.proxy_origin, cfg.upstream_host_header)
    fwd_hdrs, _ = pws.rewrite_upstream_headers(headers, origins, for_ws=False)
    await _proxy_http_upstream(method, url, fwd_hdrs, req_body, (send, cfg, via_token))


async def _handle_websocket(
    scope: pws.ASGIScope, receive: pws.ASGIReceive, send: pws.ASGISend, ctx: ProxyCtx
) -> None:
    cfg, act = ctx
    headers = pws.scope_headers(scope)
    host_ok = [v for k, v in headers if k.lower() == "host"] == [urlsplit(cfg.proxy_origin).netloc]
    raw_qs = scope.get("query_string")
    tok, clean_qs = pws.split_query_token(raw_qs if isinstance(raw_qs, bytes) else b"")
    origin_ok = [v for k, v in headers if k.lower() == "origin"] == [cfg.proxy_origin]
    c_ok = _tok_ok(pws.extract_cookie(headers, cfg.auth_cookie_name), cfg.session_token)
    p_ok = _tok_ok(tok, cfg.session_token)
    auth_ok = (c_ok or p_ok or act[0]) and (tok is None or p_ok)
    try:
        safe_path = pws.resolve_proxy_path(scope) if (origin_ok and host_ok and auth_ok) else None
    except HarnessError:
        safe_path = None
    if safe_path is None:
        await receive()
        close = {"type": "websocket.close", "code": pws.WS_POLICY_VIOLATION, "reason": "Forbidden"}
        await send(close)
        return
    ws_base = "ws://" + cfg.upstream_origin.removeprefix("http://") + safe_path
    ws_url = f"{ws_base}?{clean_qs}" if clean_qs else ws_base
    origins = (cfg.upstream_origin, cfg.proxy_origin, cfg.upstream_host_header)
    fwd_hdrs, ws_origin = pws.rewrite_upstream_headers(headers, origins, for_ws=True)
    ws_ctx = (ws_url, fwd_hdrs, ws_origin, MAX_PROXY_BODY_BYTES)
    await pws.forward_preview_websocket(scope, receive, send, ws_ctx)


def build_proxy_asgi_app(config: ProxyServerConfig) -> ASGIApp:
    ctx = (config, [False])

    async def _app(scope: pws.ASGIScope, receive: pws.ASGIReceive, send: pws.ASGISend) -> None:
        if scope.get("type") == "http":
            await _handle_http(scope, receive, send, ctx)
        elif scope.get("type") == "websocket":
            await _handle_websocket(scope, receive, send, ctx)

    return _app
