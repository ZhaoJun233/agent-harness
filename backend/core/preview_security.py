"""预览代理安全校验：SSRF 回环白名单、路径净化、HTML 注入与本机端口探测。"""

from __future__ import annotations

import asyncio
import codecs
import html
import re
import socket
import sys
from contextlib import suppress
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

from pydantic import BaseModel, ConfigDict

from core.local_endpoint import DEFAULT_HOST
from core.preview_headers import (
    AUTH_COOKIE_NAME as AUTH_COOKIE_NAME,
)
from core.preview_headers import (
    FORBIDDEN_URL_CHAR_RE as FORBIDDEN_URL_CHAR_RE,
)
from core.preview_headers import (
    HOP_BY_HOP_HEADERS as HOP_BY_HOP_HEADERS,
)
from core.preview_headers import (
    SAFE_PATH_CHARS,
    rewrite_csp_header,
)
from core.preview_headers import (
    SanitizedHeaders as SanitizedHeaders,
)
from core.preview_headers import (
    is_proxy_auth_cookie_name as is_proxy_auth_cookie_name,
)
from core.preview_headers import (
    sanitize_proxy_headers as sanitize_proxy_headers,
)
from core.preview_notes import write_design_note as write_design_note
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
CHARSET_SNIFF_BYTES = 4096
_HTML_COMMENT_RE = re.compile(r"<!--(?:.*?-->|.*$)", re.DOTALL)
_META_CHARSET_RE = re.compile(
    r"""<meta\b[^>]*charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)""", re.IGNORECASE | re.DOTALL
)
_HTML_SCAN_RE = re.compile(
    r"<!--(?:.*?-->|.*$)|<script\b[^>]*>(?:.*?</script\s*>|.*$)|<meta\b[^>]*>|</body\s*>|</html\s*>",
    re.IGNORECASE | re.DOTALL,
)
_META_ATTR_RE = re.compile(
    r"""([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))""",
    re.DOTALL,
)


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


def _resolve_html_codec(html_bytes: bytes, charset: str) -> str:
    if candidate := charset.strip().strip("\"'"):
        with suppress(LookupError):
            return codecs.lookup(candidate).name
    head = html_bytes[:CHARSET_SNIFF_BYTES]
    if head.startswith(b"\xef\xbb\xbf"):
        return "utf-8"
    if head.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    stripped = _HTML_COMMENT_RE.sub("", head.decode("latin-1"))
    if match := _META_CHARSET_RE.search(stripped):
        with suppress(LookupError):
            return codecs.lookup(match.group(1)).name
    return "utf-8"


def _rewrite_meta_csp_tag(tag: str, script_csp_hash: str | None) -> str:
    is_csp, content_match, content_val = False, None, ""
    for attr in _META_ATTR_RE.finditer(tag):
        name, val = attr.group(1).lower(), next(v for v in attr.groups()[1:] if v is not None)
        if name == "http-equiv" and val.strip().lower() == "content-security-policy":
            is_csp = True
        elif name == "content":
            content_match, content_val = attr, val
    if not is_csp or content_match is None:
        return tag
    rewritten = rewrite_csp_header(html.unescape(content_val), script_csp_hash)
    if not rewritten:
        return ""
    escaped = rewritten.replace("&", "&amp;").replace('"', "&quot;")
    return f'{tag[: content_match.start()]}content="{escaped}"{tag[content_match.end() :]}'


def inject_bridge_into_html(
    html_bytes: bytes, charset: str, script_tag: str, script_csp_hash: str | None = None
) -> bytes:
    codec = _resolve_html_codec(html_bytes, charset)
    text = html_bytes.decode(codec, errors="replace")
    parts: list[str] = []
    pos, out_len, last_body, last_html = 0, 0, None, None
    for match in _HTML_SCAN_RE.finditer(text):
        prefix = text[pos : match.start()]
        parts.append(prefix)
        out_len += len(prefix)
        token = match.group(0)
        low = token.lower()
        if low.startswith("<meta"):
            token = _rewrite_meta_csp_tag(token, script_csp_hash)
        elif low.startswith("</body"):
            last_body = out_len
        elif low.startswith("</html"):
            last_html = out_len
        parts.append(token)
        out_len += len(token)
        pos = match.end()
    parts.append(text[pos:])
    rewritten = "".join(parts)
    idx = (
        last_body
        if last_body is not None
        else (last_html if last_html is not None else len(rewritten))
    )
    return f"{rewritten[:idx]}{script_tag}{rewritten[idx:]}".encode(codec, errors="replace")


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


def append_location_token(location: str, token_param: str, token: str) -> str:
    parts = urlsplit(location)
    kept = [s for s in parts.query.split("&") if s and s.partition("=")[0] != token_param]
    kept.append(f"{token_param}={quote(token, safe='')}")
    return f"{parts.path}?{'&'.join(kept)}" + (f"#{parts.fragment}" if parts.fragment else "")


def build_proxy_url(
    proxy_origin: str, path_and_query: str, token_param: str, session_token: str
) -> str:
    parts = urlsplit(path_and_query)
    pairs = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != token_param]
    pairs.append((token_param, session_token))
    return f"{proxy_origin}{parts.path or '/'}?{urlencode(pairs, doseq=True)}"
