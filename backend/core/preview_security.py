"""预览代理安全校验：SSRF 回环白名单、路径净化、HTML 注入与本机端口探测。"""

from __future__ import annotations

import asyncio
import codecs
import re
import socket
import sys
from contextlib import suppress
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

from pydantic import BaseModel, ConfigDict

from core.local_endpoint import DEFAULT_HOST
from core.preview_headers import (
    AUTH_COOKIE_NAME,
    FORBIDDEN_URL_CHAR_RE,
    HOP_BY_HOP_HEADERS,
    SAFE_PATH_CHARS,
    SanitizedHeaders,
    is_proxy_auth_cookie_name,
    sanitize_proxy_headers,
)
from core.preview_notes import write_design_note
from models.errors import HTTP_FORBIDDEN, ErrorCode, HarnessError
from models.preview import LocalPortCandidate, PreviewPortsResponse

ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
MIN_PORT = 1
MAX_PORT = 65535
PORT_PROBE_TIMEOUT_SEC = 0.15
PROD_PREVIEW_PARENT_ORIGINS = (
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
)
COMMON_DEV_PORTS = (
    (3000, "Dev Server (3000)"),
    (3001, "Dev Server (3001)"),
    (4173, "Vite Preview (4173)"),
    (4200, "Angular (4200)"),
    (4321, "Astro (4321)"),
    (5173, "Vite (5173)"),
    (5174, "Vite (5174)"),
    (8000, "HTTP Server (8000)"),
    (8080, "HTTP Server (8080)"),
    (8888, "HTTP Server (8888)"),
)
BODY_CLOSE_RE = re.compile(r"</body\s*>", re.IGNORECASE)
HTML_CLOSE_RE = re.compile(r"</html\s*>", re.IGNORECASE)


class ParsedTarget(BaseModel):
    model_config = ConfigDict(frozen=True)

    host: str
    connect_host: str
    port: int
    origin: str
    path_and_query: str
    normalized_url: str


def _forbid(message: str) -> HarnessError:
    return HarnessError(ErrorCode.FORBIDDEN, message, HTTP_FORBIDDEN)


def sanitize_proxy_path(raw_path: str) -> str:
    if FORBIDDEN_URL_CHAR_RE.search(raw_path) or "\\" in raw_path:
        raise _forbid("Path contains forbidden control characters or backslashes")
    collapsed = "/" + raw_path.lstrip("/")
    return quote(collapsed, safe=SAFE_PATH_CHARS)


def validate_loopback_target(raw_url: str, blocked_ports: frozenset[int]) -> ParsedTarget:
    if not raw_url or FORBIDDEN_URL_CHAR_RE.search(raw_url):
        raise _forbid("Target URL must not contain whitespace or control characters")
    parsed = urlsplit(raw_url)
    if parsed.scheme.lower() != "http":
        raise _forbid("Only http:// loopback URLs are allowed")
    if (
        parsed.username is not None
        or parsed.password is not None
        or "@" in parsed.netloc
        or "\\" in parsed.netloc
    ):
        raise _forbid("Userinfo or backslashes are not allowed in target URL")
    host = (parsed.hostname or "").lower()
    if host not in ALLOWED_LOOPBACK_HOSTS:
        raise _forbid(f"Non-loopback host '{host or 'empty'}' is forbidden")
    try:
        port = parsed.port
    except ValueError as exc:
        raise _forbid("Invalid port in target URL") from exc
    if port is None or port < MIN_PORT or port > MAX_PORT:
        raise _forbid("Explicit loopback port (1-65535) is required")
    if port in blocked_ports:
        raise _forbid(f"Target port {port} is reserved and blocked")
    connect_host = "[::1]" if host == "::1" else host
    origin = f"http://{connect_host}:{port}"
    safe_path = sanitize_proxy_path(parsed.path or "/")
    path_and_query = f"{safe_path}?{parsed.query}" if parsed.query else safe_path
    return ParsedTarget(
        host=host,
        connect_host=connect_host,
        port=port,
        origin=origin,
        path_and_query=path_and_query,
        normalized_url=f"{origin}{path_and_query}",
    )


def inject_bridge_into_html(html_bytes: bytes, charset: str, script_tag: str) -> bytes:
    codec = "utf-8"
    if candidate := charset.strip().strip("\"'"):
        with suppress(LookupError):
            codec = codecs.lookup(candidate).name
    text = html_bytes.decode(codec, errors="replace")
    matches = list(BODY_CLOSE_RE.finditer(text)) or list(HTML_CLOSE_RE.finditer(text))
    idx = matches[-1].start() if matches else len(text)
    return f"{text[:idx]}{script_tag}{text[idx:]}".encode(codec, errors="replace")


async def _probe_single_port(port: int, label: str) -> LocalPortCandidate | None:
    try:
        _, writer = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", port), timeout=PORT_PROBE_TIMEOUT_SEC
        )
    except (OSError, TimeoutError):
        return None
    writer.close()
    with suppress(OSError, TimeoutError):
        await writer.wait_closed()
    return LocalPortCandidate(port=port, url=f"http://127.0.0.1:{port}", label=label)


async def probe_local_dev_ports(blocked_ports: frozenset[int]) -> PreviewPortsResponse:
    tasks = [_probe_single_port(p, lbl) for p, lbl in COMMON_DEV_PORTS if p not in blocked_ports]
    found = tuple(item for item in await asyncio.gather(*tasks) if item is not None)
    return PreviewPortsResponse(ports=found)


def bind_ephemeral_loopback() -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        opt = socket.SO_EXCLUSIVEADDRUSE if sys.platform == "win32" else socket.SO_REUSEADDR
        sock.setsockopt(socket.SOL_SOCKET, opt, 1)
        sock.bind((DEFAULT_HOST, 0))
        sock.listen()
        return sock
    except BaseException:
        sock.close()
        raise


def build_proxy_url(
    proxy_origin: str, path_and_query: str, token_param: str, session_token: str
) -> str:
    parts = urlsplit(path_and_query)
    pairs = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != token_param]
    pairs.append((token_param, session_token))
    return f"{proxy_origin}{parts.path or '/'}?{urlencode(pairs, doseq=True)}"


__all__ = (
    "AUTH_COOKIE_NAME",
    "COMMON_DEV_PORTS",
    "FORBIDDEN_URL_CHAR_RE",
    "HOP_BY_HOP_HEADERS",
    "PROD_PREVIEW_PARENT_ORIGINS",
    "ParsedTarget",
    "SanitizedHeaders",
    "bind_ephemeral_loopback",
    "build_proxy_url",
    "inject_bridge_into_html",
    "is_proxy_auth_cookie_name",
    "probe_local_dev_ports",
    "sanitize_proxy_headers",
    "sanitize_proxy_path",
    "validate_loopback_target",
    "write_design_note",
)
