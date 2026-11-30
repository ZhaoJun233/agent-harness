"""本地模拟上游 HTTP + WebSocket 服务器辅助（供 Phase C1 代理集成测试使用）。"""

from __future__ import annotations

import asyncio
import json
import socket
from collections.abc import AsyncGenerator, Mapping
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import httpx
import uvicorn

from core.git_ops import git_commit_args, run_git
from core.preview_forwarder import ProxyServerConfig, build_proxy_asgi_app
from core.preview_ws_forwarder import ASGIReceive, ASGIScope, ASGISend, scope_headers


def _seed_repo_sync(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    (repo / "README.md").write_text("preview test\n", encoding="utf-8")


async def init_git_repo(repo: Path) -> None:
    await asyncio.to_thread(_seed_repo_sync, repo)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "-A"))
    identity = await git_commit_args(repo)
    await run_git(repo, (*identity, "commit", "-m", "seed"))


class MockUpstreamState:
    def __init__(self, port: int) -> None:
        self.port = port
        self.origin = f"http://127.0.0.1:{port}"
        self.seen_http_cookies: list[str] = []
        self.seen_ws_cookies: list[str] = []


async def _send_http(
    send: ASGISend, status: int, body: bytes, headers: list[tuple[bytes, bytes]]
) -> None:
    all_headers = [*headers, (b"content-length", str(len(body)).encode("ascii"))]
    await send({"type": "http.response.start", "status": status, "headers": all_headers})
    await send({"type": "http.response.body", "body": body, "more_body": False})


def _build_mock_response(
    path: str, qs_str: str, cookie_vals: list[str], origin: str
) -> tuple[int, bytes, list[tuple[bytes, bytes]]]:
    routes: dict[str, tuple[int, bytes, list[tuple[bytes, bytes]]]] = {
        "/api/data": (
            200,
            json.dumps({"ok": True, "cookies": cookie_vals, "qs": qs_str}).encode("utf-8"),
            [(b"content-type", b"application/json")],
        ),
        "/asset.js": (
            200,
            b"window.APP_BOOT = 1;",
            [(b"content-type", b"application/javascript")],
        ),
        "/status-204": (204, b"", [(b"content-type", b"text/html")]),
        "/status-304": (304, b"", [(b"content-type", b"text/html")]),
        "/redirect-internal": (302, b"", [(b"location", f"{origin}/done?ok=1".encode())]),
        "/redirect-backslash": (302, b"", [(b"location", rb"/\evil.com")]),
        "/redirect-evil": (302, b"", [(b"location", b"http://evil.example/steal")]),
        "/multi-csp": (
            200,
            b"<!doctype html><html><body><p>multi</p></body></html>",
            [
                (b"content-type", b"text/html; charset=utf-8"),
                (
                    b"content-security-policy",
                    b"default-src 'self', frame-ancestors 'none'; script-src 'self'",
                ),
            ],
        ),
        "/cdp-smoke": (
            200,
            (
                b"<!doctype html><html><body style='margin:0;padding:24px;background:#fff;'>"
                b"<div style='height:900px'></div>"
                b"<button id='cta' style='width:140px;height:44px;background:#e11d48;color:#fff;"
                b"border:none;border-radius:8px;font-size:16px;'>Save</button>"
                b"<div style='height:1500px'></div>"
                b"<script>console.error('cdp-boom');</script></body></html>"
            ),
            [(b"content-type", b"text/html; charset=utf-8")],
        ),
    }
    default = (
        200,
        b"<!doctype html><html><body><button id='cta'>Save</button></body></html>",
        [
            (b"content-type", b"text/html; charset=utf-8"),
            (b"x-frame-options", b"DENY"),
            (b"content-security-policy", b"default-src 'self'; frame-ancestors 'none'"),
        ],
    )
    return routes.get(path, default)


async def _handle_mock_http(scope: ASGIScope, send: ASGISend, state: MockUpstreamState) -> None:
    path = str(scope.get("path") or "/")
    raw_qs = scope.get("query_string")
    qs_str = raw_qs.decode("latin-1") if isinstance(raw_qs, bytes) else ""
    cookie_vals = [v for k, v in scope_headers(scope) if k.lower() == "cookie"]
    state.seen_http_cookies.append("; ".join(cookie_vals))
    status, body, headers = _build_mock_response(path, qs_str, cookie_vals, state.origin)
    if status in {204, 304}:
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": b"", "more_body": False})
        return
    await _send_http(send, status, body, headers)


async def _handle_mock_ws(
    scope: ASGIScope, receive: ASGIReceive, send: ASGISend, state: MockUpstreamState
) -> None:
    headers = scope_headers(scope)
    state.seen_ws_cookies.append("; ".join(v for k, v in headers if k.lower() == "cookie"))
    await receive()
    await send({"type": "websocket.accept"})
    while True:
        msg = await receive()
        mtype = msg.get("type")
        if mtype == "websocket.disconnect":
            return
        if mtype == "websocket.receive":
            text, data = msg.get("text"), msg.get("bytes")
            if isinstance(text, str):
                await send({"type": "websocket.send", "text": f"hmr:{text}"})
            elif isinstance(data, bytes):
                await send({"type": "websocket.send", "bytes": b"bin:" + data})


@asynccontextmanager
async def run_mock_upstream() -> AsyncGenerator[MockUpstreamState, None]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen()
    port = int(sock.getsockname()[1])
    state = MockUpstreamState(port)

    async def _app(scope: ASGIScope, receive: ASGIReceive, send: ASGISend) -> None:
        if scope.get("type") == "http":
            await _handle_mock_http(scope, send, state)
        elif scope.get("type") == "websocket":
            await _handle_mock_ws(scope, receive, send, state)

    config = uvicorn.Config(
        _app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
        access_log=False,
        ws="websockets-sansio",
        lifespan="off",
        timeout_graceful_shutdown=1,
    )
    server = uvicorn.Server(config)
    config.load()
    server.lifespan = config.lifespan_class(config)
    started = asyncio.Event()

    async def _serve() -> None:
        await server.startup(sockets=[sock])
        started.set()
        try:
            if not server.should_exit:
                await server.main_loop()
        finally:
            if server.started:
                await server.shutdown(sockets=[sock])

    task = asyncio.create_task(_serve())
    await asyncio.wait_for(started.wait(), timeout=5.0)
    try:
        yield state
    finally:
        server.should_exit = True
        with suppress(BaseException):
            await asyncio.wait_for(task, timeout=3.0)
        with suppress(OSError):
            sock.close()


async def is_port_open(port: int) -> bool:
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), timeout=0.2)
    except (OSError, TimeoutError):
        return False
    writer.close()
    await writer.wait_closed()
    return True


async def assert_unauth_ws_closes_1008() -> None:
    async with httpx.AsyncClient(trust_env=False) as dummy:
        asgi = build_proxy_asgi_app(
            ProxyServerConfig(
                upstream_origin="http://127.0.0.1:9999",
                upstream_host_header="127.0.0.1:9999",
                proxy_origin="http://127.0.0.1:9998",
                session_token="secret",
                bridge_script_tag="",
                client=dummy,
            )
        )
        sent: list[dict[str, object]] = []

        async def _recv() -> dict[str, object]:
            return {"type": "websocket.connect"}

        async def _send(msg: Mapping[str, object]) -> None:
            sent.append(dict(msg))

        scope: dict[str, object] = {
            "type": "websocket",
            "path": "/hmr",
            "headers": (),
            "query_string": b"",
        }
        await asgi(scope, _recv, _send)
        assert sent == [{"type": "websocket.close", "code": 1008, "reason": "Forbidden"}]


def sample_design_note_payload() -> dict[str, object]:
    return {
        "page_url": "http://127.0.0.1:5173/settings",
        "viewport": {"width": 1280, "height": 800},
        "selector": "button#save\r\n\x1b[31m",
        "outer_html": "<button id='save'>Save</button>",
        "computed_styles": {"display": "flex", "paddingTop": "8px"},
        "bounding_rect": {"x": 10.5, "y": 20.0, "width": 120.0, "height": 36.0},
        "text_summary": "Save changes",
        "source_hint": {
            "file_name": "src/App.tsx",
            "line_number": 42,
            "column_number": 8,
            "component_name": "SaveButton",
        },
        "console_errors": ["TypeError: undefined is not a function"],
        "user_note": "Make button primary accent\nwith 12px padding\x07\x9b",
    }
