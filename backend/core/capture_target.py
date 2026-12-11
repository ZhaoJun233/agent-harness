from typing import TYPE_CHECKING
from urllib.parse import quote, urlsplit

from core.preview_security import FORBIDDEN_URL_CHAR_RE, validate_loopback_target
from core.preview_ws_forwarder import split_query_token
from models.errors import HTTP_FORBIDDEN, HTTP_NOT_FOUND, ErrorCode, HarnessError

if TYPE_CHECKING:
    from core.preview_proxy import PreviewProxyManager


def resolve_capture_target_url(
    manager: "PreviewProxyManager", ws_id: str, session_id: str | None, page_url: str
) -> str:
    if session_id is None:
        return validate_loopback_target(page_url, manager.blocked_ports).normalized_url
    session = next((s for s in manager.list_sessions(ws_id) if s.session_id == session_id), None)
    if session is None:
        raise HarnessError(
            ErrorCode.NOT_FOUND, f"Preview session not found: {session_id}", HTTP_NOT_FOUND
        )
    candidate = page_url
    if not FORBIDDEN_URL_CHAR_RE.search(candidate):
        parsed = urlsplit(page_url)
        origin = f"{parsed.scheme}://{parsed.netloc}".lower()
        if origin == session.proxy_origin:
            target = urlsplit(session.target_url)
            query = quote(parsed.query, safe="=&/?:@!$'()*+,;=-._~%").encode("ascii")
            _, clean = split_query_token(query)
            candidate = target._replace(
                path=parsed.path or "/", query=clean, fragment=parsed.fragment
            ).geturl()
    target = validate_loopback_target(candidate, manager.blocked_ports)
    if target.origin != validate_loopback_target(session.target_url, manager.blocked_ports).origin:
        raise HarnessError(
            ErrorCode.FORBIDDEN, "Capture target does not belong to preview session", HTTP_FORBIDDEN
        )
    return target.normalized_url
