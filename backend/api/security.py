"""HTTP 请求伪造防护（X-Harness-Client 权限拆分）与 WebSocket 来源白名单校验。"""

from __future__ import annotations

import re
from typing import Annotated

from fastapi import Header, WebSocket, status

from models.errors import HTTP_FORBIDDEN, ErrorCode, HarnessError

DESKTOP_CLIENT_HEADER = "desktop-ui"
ALLOWED_HOOK_CLIENT_HEADERS = frozenset({"desktop-ui", "cli-hook"})
FIXED_ALLOWED_ORIGINS = frozenset(
    {"tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"}
)
LOOPBACK_ORIGIN_RE = re.compile(r"^https?://(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$")
CORS_ORIGIN_REGEX = (
    r"^(?:https?://(?:localhost|127\.0\.0\.1)(?::\d{1,5})?|"
    r"tauri://localhost|https?://tauri\.localhost)$"
)


def is_allowed_origin(origin: str | None) -> bool:
    if not origin or origin.lower() == "null":
        return False
    if origin in FIXED_ALLOWED_ORIGINS:
        return True
    return bool(LOOPBACK_ORIGIN_RE.fullmatch(origin))


async def verify_client_header(
    x_harness_client: Annotated[str | None, Header()] = None,
) -> str:
    if x_harness_client != DESKTOP_CLIENT_HEADER:
        raise HarnessError(
            ErrorCode.FORBIDDEN,
            "Missing or invalid X-Harness-Client header",
            HTTP_FORBIDDEN,
        )
    return x_harness_client


async def verify_hook_client_header(
    x_harness_client: Annotated[str | None, Header()] = None,
) -> str:
    if x_harness_client not in ALLOWED_HOOK_CLIENT_HEADERS:
        raise HarnessError(
            ErrorCode.FORBIDDEN,
            "Missing or invalid X-Harness-Client header",
            HTTP_FORBIDDEN,
        )
    return x_harness_client


async def verify_ws_origin(websocket: WebSocket) -> bool:
    origin = websocket.headers.get("origin")
    if is_allowed_origin(origin):
        return True
    await websocket.close(code=status.WS_1008_POLICY_VIOLATION, reason="Untrusted WebSocket origin")
    return False
