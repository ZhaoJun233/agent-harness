"""FastAPI 异常序列化注册与 CLI 参数校验辅助纯函数。"""

from __future__ import annotations

import argparse
import os
import sys
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import cast

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from core.local_endpoint import DEFAULT_HOST, DEFAULT_PORT
from models.errors import (
    HTTP_BAD_REQUEST,
    HTTP_FORBIDDEN,
    HTTP_INTERNAL_ERROR,
    HTTP_NOT_FOUND,
    ErrorCode,
    ErrorResponse,
    HarnessError,
)

MIN_PORT = 1
MAX_PORT = 65535


def _map_http_error_code(status_code: int) -> ErrorCode:
    if status_code == HTTP_NOT_FOUND:
        return ErrorCode.NOT_FOUND
    if status_code == HTTP_FORBIDDEN:
        return ErrorCode.FORBIDDEN
    return (
        ErrorCode.INTERNAL_ERROR
        if status_code >= HTTP_INTERNAL_ERROR
        else ErrorCode.VALIDATION_ERROR
    )


def _format_validation_error(exc: RequestValidationError) -> str:
    parts: list[str] = []
    for raw_err in exc.errors():
        if not isinstance(raw_err, Mapping):
            continue
        err = cast(Mapping[str, object], raw_err)
        loc_raw = err.get("loc", ())
        loc = (
            ".".join(str(p) for p in cast(Sequence[object], loc_raw))
            if isinstance(loc_raw, list | tuple)
            else ""
        )
        detail = str(err.get("msg", "Invalid input"))
        parts.append(f"{loc}: {detail}" if loc else detail)
    return "; ".join(parts)[:300] or "Invalid request payload"


def register_exception_handlers(app: FastAPI) -> None:
    @app.exception_handler(HarnessError)
    async def _harness_error_handler(_request: Request, exc: HarnessError) -> JSONResponse:
        body = ErrorResponse(code=exc.code, message=exc.message)
        return JSONResponse(status_code=exc.status_code, content=body.model_dump())

    @app.exception_handler(StarletteHTTPException)
    async def _http_error_handler(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
        body = ErrorResponse(
            code=_map_http_error_code(exc.status_code), message=str(exc.detail or "Request error")
        )
        return JSONResponse(status_code=exc.status_code, content=body.model_dump())

    @app.exception_handler(RequestValidationError)
    async def _validation_error_handler(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        body = ErrorResponse(code=ErrorCode.VALIDATION_ERROR, message=_format_validation_error(exc))
        return JSONResponse(status_code=HTTP_BAD_REQUEST, content=body.model_dump())

    @app.exception_handler(Exception)
    async def _fallback_error_handler(_request: Request, _exc: Exception) -> JSONResponse:
        body = ErrorResponse(code=ErrorCode.INTERNAL_ERROR, message="Internal server error")
        return JSONResponse(status_code=HTTP_INTERNAL_ERROR, content=body.model_dump())


def _parse_port(raw: str) -> int:
    try:
        port = int(raw)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"Invalid port: {raw}") from exc
    if not MIN_PORT <= port <= MAX_PORT:
        raise argparse.ArgumentTypeError(f"Port must be between {MIN_PORT} and {MAX_PORT}")
    return port


def _parse_positive_pid(raw: str) -> int:
    try:
        pid = int(raw)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"Invalid parent PID: {raw}") from exc
    if pid <= 0:
        raise argparse.ArgumentTypeError(f"Parent PID must be positive: {raw}")
    return pid


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Agent Harness Backend Server")
    parser.add_argument("--host", choices=(DEFAULT_HOST, "localhost"), default=DEFAULT_HOST)
    parser.add_argument("--port", type=_parse_port, default=DEFAULT_PORT)
    parser.add_argument("--workspace", default=None)
    parser.add_argument("--parent-pid", type=_parse_positive_pid, default=None)
    parser.add_argument("--allow-dev-origin", action="store_true", default=False)
    return parser.parse_args()


def is_dir_writable_sync(path: Path) -> bool:
    target = path / ".harness" if (path / ".harness").is_dir() else path
    try:
        with tempfile.NamedTemporaryFile(dir=target, prefix=".harness_write_probe_"):
            return True
    except OSError:
        return False


def default_user_data_dir() -> Path:
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        base = Path(local_app) / "AgentHarness" if local_app else Path.home() / ".agent-harness"
    else:
        base = Path.home() / ".agent-harness"
    base.mkdir(parents=True, exist_ok=True)
    return base


def default_user_workspace() -> Path:
    workspace = default_user_data_dir() / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    return workspace
