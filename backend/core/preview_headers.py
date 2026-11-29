"""预览代理响应头清洗：多策略 CSP 处理、内联脚本哈希放行与重定向路径加固。"""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from urllib.parse import quote, urlsplit

from pydantic import BaseModel, ConfigDict

AUTH_COOKIE_NAME = "__harness_preview_auth"
HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
    }
)
CSP_HEADERS = frozenset({"content-security-policy", "content-security-policy-report-only"})
FORBIDDEN_URL_CHAR_RE = re.compile(r"[\x00-\x20\x7f-\x9f]")
SAFE_PATH_CHARS = "/:@!$&'()*+,;=-._~%"
SAFE_QUERY_CHARS = "/?:@!$&'()*+,;=-._~%"
DEFAULT_HTTP_PORT = 80
DEFAULT_HTTPS_PORT = 443


class SanitizedHeaders(BaseModel):
    model_config = ConfigDict(frozen=True)

    headers: tuple[tuple[bytes, bytes], ...]
    blocked_redirect: bool = False


def is_proxy_auth_cookie_name(name: str) -> bool:
    return name == AUTH_COOKIE_NAME or name.startswith(f"{AUTH_COOKIE_NAME}_")


def _has_hash_or_nonce_or_strict(tokens: Sequence[str]) -> bool:
    for raw in tokens:
        tok = raw.lower()
        if tok == "'strict-dynamic'" or tok.startswith(
            ("'nonce-", "'sha256-", "'sha384-", "'sha512-")
        ):
            return True
    return False


def _append_hash_to_directive(directive: str, script_hash: str) -> str:
    tokens = directive.split()
    values = tokens[1:]
    if script_hash in values:
        return directive
    lowered = [tok.lower() for tok in values]
    if "'unsafe-inline'" in lowered and not _has_hash_or_nonce_or_strict(values):
        return directive
    if len(tokens) == 2 and lowered[0] == "'none'":  # noqa: PLR2004
        return f"{tokens[0]} {script_hash}"
    return f"{directive} {script_hash}"


def _rewrite_single_csp_policy(policy: str, script_hash: str | None) -> str:
    kept: list[str] = []
    for raw_part in policy.split(";"):
        part = raw_part.strip()
        if not part:
            continue
        if part.split(None, 1)[0].lower() != "frame-ancestors":
            kept.append(part)
    if not kept or not script_hash:
        return "; ".join(kept)
    names = [item.split(None, 1)[0].lower() for item in kept]
    targets = [idx for idx, name in enumerate(names) if name in {"script-src", "script-src-elem"}]
    if not targets:
        targets = [idx for idx, name in enumerate(names) if name == "default-src"]
    for idx in targets:
        kept[idx] = _append_hash_to_directive(kept[idx], script_hash)
    return "; ".join(kept)


def rewrite_csp_header(value: str, script_hash: str | None) -> str:
    rewritten = [
        cleaned
        for raw_policy in value.split(",")
        if raw_policy.strip() and (cleaned := _rewrite_single_csp_policy(raw_policy, script_hash))
    ]
    return ", ".join(rewritten)


def _origin_key(origin: str) -> tuple[str, str, int | None]:
    parts = urlsplit(origin)
    scheme = parts.scheme.lower()
    try:
        port = parts.port
    except ValueError:
        port = None
    if port is None:
        if scheme == "http":
            port = DEFAULT_HTTP_PORT
        elif scheme == "https":
            port = DEFAULT_HTTPS_PORT
    return scheme, (parts.hostname or "").lower(), port


def _encode_safe_rel(path: str, query: str, fragment: str, collapse_leading: bool) -> str:
    norm_path = "/" + path.lstrip("/") if collapse_leading else path
    rel = quote(norm_path, safe=SAFE_PATH_CHARS)
    if query:
        rel = f"{rel}?{quote(query, safe=SAFE_QUERY_CHARS)}"
    if fragment:
        rel = f"{rel}#{quote(fragment, safe=SAFE_QUERY_CHARS)}"
    return rel


def _rewrite_location(
    location: str, upstream_origin: str, proxy_origin: str
) -> tuple[str | None, bool]:
    trimmed = location.strip()
    if not trimmed or FORBIDDEN_URL_CHAR_RE.search(trimmed):
        return None, True
    path_head = trimmed.split("#", 1)[0].split("?", 1)[0]
    if "\\" in path_head or trimmed.startswith("//"):
        return None, True
    parts = urlsplit(trimmed)
    if not parts.scheme and not parts.netloc:
        collapse = parts.path.startswith("/")
        return _encode_safe_rel(parts.path, parts.query, parts.fragment, collapse), False
    if _origin_key(trimmed) not in {_origin_key(upstream_origin), _origin_key(proxy_origin)}:
        return None, True
    if "\\" in parts.path:
        return None, True
    return _encode_safe_rel(parts.path or "/", parts.query, parts.fragment, True), False


def _sanitize_single_header(
    raw_name: str,
    raw_val: str,
    drop_names: frozenset[str],
    context: tuple[str, str, str | None],
) -> tuple[tuple[bytes, bytes] | None, bool]:
    lower = raw_name.lower()
    is_auth_cookie = lower == "set-cookie" and is_proxy_auth_cookie_name(
        raw_val.split("=", 1)[0].strip()
    )
    is_bad_cl = lower == "content-length" and not raw_val.strip().isdigit()
    if lower in drop_names or is_auth_cookie or is_bad_cl:
        return None, False
    upstream_origin, proxy_origin, script_hash = context
    if lower in CSP_HEADERS:
        cleaned_csp = rewrite_csp_header(raw_val, script_hash)
        if not cleaned_csp:
            return None, False
        return (lower.encode("latin-1"), cleaned_csp.encode("latin-1")), False
    if lower == "location":
        rewritten, blocked = _rewrite_location(raw_val, upstream_origin, proxy_origin)
        if blocked or rewritten is None:
            return None, True
        return (b"location", rewritten.encode("latin-1")), False
    return (lower.encode("latin-1"), raw_val.encode("latin-1")), False


def sanitize_proxy_headers(
    raw_headers: Sequence[tuple[str, str]],
    upstream_origin: str,
    proxy_origin: str,
    body_rewritten: bool = False,
    script_csp_hash: str | None = None,
) -> SanitizedHeaders:
    extra_hop = frozenset(
        tok.strip().lower()
        for name, val in raw_headers
        if name.lower() == "connection"
        for tok in val.split(",")
        if tok.strip()
    )
    drop_names = HOP_BY_HOP_HEADERS | extra_hop | {"x-frame-options", "referrer-policy"}
    if body_rewritten:
        drop_names |= {"content-length", "content-encoding"}
    cleaned: list[tuple[bytes, bytes]] = []
    blocked_redirect = False
    context = (upstream_origin, proxy_origin, script_csp_hash if body_rewritten else None)
    for raw_name, raw_val in raw_headers:
        entry, blocked = _sanitize_single_header(raw_name, raw_val, drop_names, context)
        if blocked:
            blocked_redirect = True
        elif entry is not None:
            cleaned.append(entry)
    cleaned.append((b"referrer-policy", b"same-origin"))
    return SanitizedHeaders(headers=tuple(cleaned), blocked_redirect=blocked_redirect)


async def send_text_response(
    send: Callable[[Mapping[str, object]], Awaitable[None]],
    status: int,
    text: str,
    extra_headers: Sequence[tuple[bytes, bytes]] = (),
) -> None:
    body = text.encode("utf-8")
    headers: list[tuple[bytes, bytes]] = [
        (b"content-type", b"text/plain; charset=utf-8"),
        (b"content-length", str(len(body)).encode("ascii")),
        *extra_headers,
    ]
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body, "more_body": False})


async def read_bounded_request_body(
    receive: Callable[[], Awaitable[Mapping[str, object]]], max_bytes: int
) -> bytes | None:
    chunks = bytearray()
    while True:
        msg = await receive()
        if msg.get("type") != "http.request":
            break
        chunk = msg.get("body")
        if isinstance(chunk, bytes) and chunk:
            if len(chunks) + len(chunk) > max_bytes:
                return None
            chunks.extend(chunk)
        if not msg.get("more_body"):
            break
    return bytes(chunks)


def extract_charset(content_type: str) -> str:
    for part in content_type.split(";")[1:]:
        key, sep, val = part.partition("=")
        if sep and key.strip().lower() == "charset":
            return val.strip().strip("\"'")
    return ""


def exceeds_declared_content_length(raw_header: str | None, max_bytes: int) -> bool:
    if raw_header is None:
        return False
    with suppress(ValueError):
        return int(raw_header.strip()) > max_bytes
    return False
