"""HTTP 请求伪造防护（X-Harness-Client 权限拆分）与 WebSocket 来源白名单校验。"""

from __future__ import annotations

from typing import Annotated

from fastapi import Header, Request, WebSocket, status

from models.errors import HTTP_CONFLICT, HTTP_FORBIDDEN, ErrorCode, HarnessError

DESKTOP_CLIENT_HEADER = "desktop-ui"
ALLOWED_HOOK_CLIENT_HEADERS = frozenset({"desktop-ui", "cli-hook"})
PROD_ALLOWED_ORIGINS = frozenset(
    {
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    }
)
DEV_ALLOWED_ORIGINS = frozenset({"http://127.0.0.1:5173", "http://localhost:5173"})
ALLOWED_ORIGINS = PROD_ALLOWED_ORIGINS | DEV_ALLOWED_ORIGINS


def allowed_origins_for(allow_dev_origin: bool) -> frozenset[str]:
    return ALLOWED_ORIGINS if allow_dev_origin else PROD_ALLOWED_ORIGINS


def is_allowed_origin(origin: str | None, allow_dev_origin: bool = False) -> bool:
    return bool(origin) and origin in allowed_origins_for(allow_dev_origin)


def _runtime_parent_pid(app: object) -> int | None:
    state = getattr(app, "state", None)
    registry = getattr(state, "registry", None)
    pid = getattr(registry, "parent_pid", None)
    return pid if isinstance(pid, int) else None


def _parse_pid_or_none(raw: str | None) -> int | None:
    if raw is None or not raw.strip():
        return None
    val = int(raw.strip())
    if val <= 0:
        raise ValueError("Parent PID must be a positive integer")
    return val


async def verify_client_header(
    request: Request,
    x_harness_client: Annotated[str | None, Header()] = None,
    x_harness_parent_pid: Annotated[str | None, Header()] = None,
) -> str:
    if x_harness_client != DESKTOP_CLIENT_HEADER:
        raise HarnessError(
            ErrorCode.FORBIDDEN,
            "Missing or invalid X-Harness-Client header",
            HTTP_FORBIDDEN,
        )
    try:
        expected_pid = _parse_pid_or_none(x_harness_parent_pid)
    except ValueError as exc:
        raise HarnessError(
            ErrorCode.VALIDATION_ERROR, "Invalid X-Harness-Parent-Pid header"
        ) from exc
    if expected_pid is not None and _runtime_parent_pid(request.app) != expected_pid:
        raise HarnessError(
            ErrorCode.CONFLICT,
            "Backend instance belongs to a different desktop window",
            HTTP_CONFLICT,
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
    allow_dev = bool(getattr(getattr(websocket.app, "state", None), "allow_dev_origin", False))
    if not is_allowed_origin(origin, allow_dev_origin=allow_dev):
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION, reason="Untrusted WebSocket origin"
        )
        return False
    raw_pid = websocket.query_params.get("parent_pid")
    try:
        expected_pid = _parse_pid_or_none(raw_pid)
    except ValueError:
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION, reason="Invalid parent_pid query"
        )
        return False
    if expected_pid is not None and _runtime_parent_pid(websocket.app) != expected_pid:
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION, reason="Instance parent_pid mismatch"
        )
        return False
    return True
