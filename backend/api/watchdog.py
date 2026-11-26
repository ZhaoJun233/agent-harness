"""FastAPI 异常序列化注册与 CLI 参数校验辅助纯函数。"""

from __future__ import annotations

import argparse

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from core.local_endpoint import DEFAULT_HOST, DEFAULT_PORT
from models.errors import (
    HTTP_BAD_REQUEST,
    HTTP_INTERNAL_ERROR,
    ErrorCode,
    ErrorResponse,
    HarnessError,
)

MIN_PORT = 1
MAX_PORT = 65535


def register_exception_handlers(app: FastAPI) -> None:
    @app.exception_handler(HarnessError)
    async def _harness_error_handler(_request: Request, exc: HarnessError) -> JSONResponse:
        body = ErrorResponse(code=exc.code, message=exc.message)
        return JSONResponse(status_code=exc.status_code, content=body.model_dump())

    @app.exception_handler(RequestValidationError)
    async def _validation_error_handler(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        body = ErrorResponse(code=ErrorCode.VALIDATION_ERROR, message=str(exc))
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


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Agent Harness Backend Server")
    parser.add_argument("--host", choices=(DEFAULT_HOST, "localhost"), default=DEFAULT_HOST)
    parser.add_argument("--port", type=_parse_port, default=DEFAULT_PORT)
    parser.add_argument("--workspace", default=None)
    parser.add_argument("--parent-pid", type=int, default=None)
    return parser.parse_args()
