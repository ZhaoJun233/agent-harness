"""预览代理 WebSocket（Vite/Webpack HMR）双向转发与 ASGI 头部/查询/路径解析辅助。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from typing import cast
from urllib.parse import unquote_plus, urlsplit

from websockets.asyncio.client import ClientConnection
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import WebSocketException
from websockets.typing import Origin, Subprotocol

from core.preview_security import (
    HOP_BY_HOP_HEADERS,
    is_proxy_auth_cookie_name,
    sanitize_proxy_path,
)

ASGIScope = Mapping[str, object]
ASGIMessage = Mapping[str, object]
ASGIReceive = Callable[[], Awaitable[ASGIMessage]]
ASGISend = Callable[[ASGIMessage], Awaitable[None]]

TOKEN_QUERY_PARAM = "__harness_preview_token"
PAIR_LEN, WS_OPEN_TIMEOUT_SEC = 2, 10.0
WS_NORMAL_CLOSURE, WS_POLICY_VIOLATION, WS_INTERNAL_ERROR = 1000, 1008, 1011
UPSTREAM_SKIP_HEADERS = HOP_BY_HOP_HEADERS | frozenset(
    {"host", "content-length", "accept-encoding"}
)
WS_SKIP_HEADERS = UPSTREAM_SKIP_HEADERS | frozenset(
    {
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-extensions",
        "sec-websocket-protocol",
        "origin",
    }
)


def scope_headers(scope: ASGIScope) -> list[tuple[str, str]]:
    raw = scope.get("headers")
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)):
        return []
    result: list[tuple[str, str]] = []
    for item in cast(Sequence[object], raw):
        if isinstance(item, tuple):
            pair = cast(tuple[object, ...], item)
            if len(pair) == PAIR_LEN and isinstance(pair[0], bytes) and isinstance(pair[1], bytes):
                result.append((pair[0].decode("latin-1"), pair[1].decode("latin-1")))
    return result


def extract_header(headers: Sequence[tuple[str, str]], target_name: str) -> str | None:
    needle = target_name.lower()
    for name, value in headers:
        if name.lower() == needle:
            return value
    return None


def extract_cookie(headers: Sequence[tuple[str, str]], target_name: str) -> str | None:
    for name, value in headers:
        if name.lower() != "cookie":
            continue
        for chunk in value.split(";"):
            key, sep, val = chunk.partition("=")
            if sep and key.strip() == target_name:
                return val.strip()
    return None


def strip_auth_cookie(cookie_value: str) -> str | None:
    kept: list[str] = []
    for chunk in cookie_value.split(";"):
        key, sep, _ = chunk.partition("=")
        if sep and is_proxy_auth_cookie_name(key.strip()):
            continue
        trimmed = chunk.strip()
        if trimmed:
            kept.append(trimmed)
    return "; ".join(kept) if kept else None


def split_query_token(raw_qs: bytes) -> tuple[str | None, str]:
    raw_text = raw_qs.decode("latin-1")
    if not raw_text:
        return None, ""
    token: str | None = None
    kept: list[str] = []
    for seg in raw_text.split("&"):
        key, sep, val = seg.partition("=")
        if unquote_plus(key) == TOKEN_QUERY_PARAM:
            token = unquote_plus(val) if sep else ""
        elif seg:
            kept.append(seg)
    if token is None:
        return None, raw_text
    return token, "&".join(kept)


def resolve_proxy_path(scope: ASGIScope) -> str:
    raw_path = scope.get("raw_path")
    if isinstance(raw_path, bytes) and raw_path:
        raw_str = raw_path.decode("latin-1").split("?", 1)[0]
        return sanitize_proxy_path(raw_str)
    return sanitize_proxy_path(str(scope.get("path") or "/"))


def _matches_origin_prefix(value: str, origin: str) -> bool:
    return value == origin or value.startswith(f"{origin}/")


def _strip_referer_token(value: str) -> str:
    parts = urlsplit(value)
    if not parts.query:
        return value
    token, clean_qs = split_query_token(parts.query.encode("latin-1"))
    if token is None:
        return value
    base = f"{parts.scheme}://{parts.netloc}{parts.path}" if parts.scheme else parts.path
    frag = f"#{parts.fragment}" if parts.fragment else ""
    return f"{base}?{clean_qs}{frag}" if clean_qs else f"{base}{frag}"


def _rewrite_single_header(
    name: str, value: str, origins: tuple[str, str], skip: frozenset[str]
) -> tuple[str, str] | None:
    lower = name.lower()
    if lower in skip:
        return None
    if lower == "cookie":
        return (name, cleaned) if (cleaned := strip_auth_cookie(value)) else None
    upstream_origin, proxy_origin = origins
    if lower == "referer":
        ref = _strip_referer_token(value)
        return (
            (name, upstream_origin + ref[len(proxy_origin) :])
            if _matches_origin_prefix(ref, proxy_origin)
            else (name, ref)
        )
    return (name, value)


def rewrite_upstream_headers(
    headers: Sequence[tuple[str, str]],
    origins: tuple[str, str, str],
    for_ws: bool,
) -> tuple[list[tuple[str, str]], str | None]:
    upstream_origin, proxy_origin, upstream_host = origins
    skip = WS_SKIP_HEADERS if for_ws else UPSTREAM_SKIP_HEADERS
    forwarded: list[tuple[str, str]] = []
    ws_origin: str | None = None
    for name, value in headers:
        if name.lower() == "origin":
            rewritten = upstream_origin if value == proxy_origin else value
            if for_ws:
                ws_origin = rewritten
            else:
                forwarded.append((name, rewritten))
            continue
        entry = _rewrite_single_header(name, value, (upstream_origin, proxy_origin), skip)
        if entry is not None:
            forwarded.append(entry)
    if not for_ws:
        forwarded.append(("host", upstream_host))
    return forwarded, ws_origin


async def _ws_client_to_upstream(receive: ASGIReceive, upstream: ClientConnection) -> None:
    while True:
        msg = await receive()
        if msg.get("type") == "websocket.disconnect":
            return
        if msg.get("type") != "websocket.receive":
            continue
        if isinstance(text := msg.get("text"), str):
            await upstream.send(text)
        elif isinstance(data := msg.get("bytes"), bytes):
            await upstream.send(data)


async def _ws_upstream_to_client(send: ASGISend, upstream: ClientConnection) -> None:
    async for payload in upstream:
        key, val = ("text", payload) if isinstance(payload, str) else ("bytes", bytes(payload))
        await send({"type": "websocket.send", key: val})


async def _pump_ws(receive: ASGIReceive, send: ASGISend, upstream: ClientConnection) -> None:
    t1 = asyncio.create_task(_ws_client_to_upstream(receive, upstream))
    t2 = asyncio.create_task(_ws_upstream_to_client(send, upstream))
    try:
        _, pending = await asyncio.wait((t1, t2), return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        with suppress(BaseException):
            await asyncio.gather(t1, t2, return_exceptions=True)
    finally:
        with suppress(Exception):
            await send({"type": "websocket.close", "code": WS_NORMAL_CLOSURE})


def _extract_subprotocols(scope: ASGIScope) -> list[Subprotocol] | None:
    raw = scope.get("subprotocols")
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)):
        return None
    subs = [Subprotocol(s) for s in cast(Sequence[object], raw) if isinstance(s, str)]
    return subs or None


async def forward_preview_websocket(
    scope: ASGIScope,
    receive: ASGIReceive,
    send: ASGISend,
    ws_params: tuple[str, list[tuple[str, str]], str | None, int],
) -> None:
    ws_url, fwd_headers, ws_origin, max_size = ws_params
    await receive()
    try:
        async with ws_connect(
            ws_url,
            origin=Origin(ws_origin) if ws_origin else None,
            subprotocols=_extract_subprotocols(scope),
            additional_headers=fwd_headers,
            proxy=None,
            open_timeout=WS_OPEN_TIMEOUT_SEC,
            max_size=max_size,
        ) as upstream:
            msg: dict[str, object] = {"type": "websocket.accept"}
            if upstream.subprotocol:
                msg["subprotocol"] = str(upstream.subprotocol)
            await send(msg)
            await _pump_ws(receive, send, upstream)
    except (OSError, WebSocketException, TimeoutError):
        with suppress(Exception):
            err = {
                "type": "websocket.close",
                "code": WS_INTERNAL_ERROR,
                "reason": "Upstream WS error",
            }
            await send(err)
