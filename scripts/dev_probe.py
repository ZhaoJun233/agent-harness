"""开发启动器端口与后端健康指纹异步探测纯函数。"""

from __future__ import annotations

import asyncio
import json
from contextlib import suppress
from http import HTTPStatus
from typing import cast

HTTP_PROBE_TIMEOUT_SEC = 1.0
HTTP_READ_LIMIT = 4096


async def is_port_open(host: str, port: int) -> bool:
    try:
        _, writer = await asyncio.open_connection(host, port)
    except OSError:
        return False
    writer.close()
    with suppress(OSError):
        await writer.wait_closed()
    return True


async def is_backend_healthy(host: str, port: int) -> bool:
    import httpx

    try:
        async with (
            asyncio.timeout(HTTP_PROBE_TIMEOUT_SEC),
            httpx.AsyncClient(trust_env=False) as client,
            client.stream("GET", f"http://{host}:{port}/api/health") as response,
        ):
            if response.status_code != HTTPStatus.OK:
                return False
            body = bytearray()
            async for chunk in response.aiter_bytes():
                if len(body) + len(chunk) > HTTP_READ_LIMIT:
                    return False
                body.extend(chunk)
            payload: object = json.loads(body)
            return (
                isinstance(payload, dict)
                and cast(dict[str, object], payload).get("app") == "agent-harness"
            )
    except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
        return False
