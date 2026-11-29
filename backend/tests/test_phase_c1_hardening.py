"""Phase C1 对抗性加固回归测试：开放重定向、分端口 Cookie、WS Origin 与 CSP/查询保真。"""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from main import create_app
from tests.preview_test_helpers import init_git_repo, run_mock_upstream
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.typing import Origin

from core.preview_bridge_js import BRIDGE_MARKER, build_design_mode_bridge_js
from core.preview_forwarder import ProxyServerConfig, build_proxy_asgi_app
from core.preview_security import AUTH_COOKIE_NAME

DESKTOP_HEADERS = (("X-Harness-Client", "desktop-ui"),)


async def test_open_redirect_normalization_and_backslash_block(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    app = create_app(repo, allow_dev_origin=True)
    headers = dict(DESKTOP_HEADERS)
    async with (
        run_mock_upstream() as upstream,
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as api,
        AsyncClient(follow_redirects=False, trust_env=False) as direct,
    ):
        ws_id = (await api.get("/api/health")).json()["active_workspace_id"]
        info = (
            await api.post(
                f"/api/workspaces/{ws_id}/preview/sessions",
                headers=headers,
                json={"target_url": upstream.origin},
            )
        ).json()
        proxy_origin = str(info["proxy_origin"])
        auth_token = parse_qs(urlsplit(str(info["proxy_url"])).query)["__harness_preview_token"][0]
        port = int(urlsplit(proxy_origin).port or 0)
        cookie_hdr = f"{AUTH_COOKIE_NAME}_{port}={auth_token}"

        # Double-slash path with valid token normalizes to single slash and never open-redirects.
        entry = await direct.get(f"{proxy_origin}//evil.com/?__harness_preview_token={auth_token}")
        assert entry.status_code == 200
        assert "location" not in entry.headers

        # Backslash relative redirect from upstream must be blocked with 403.
        bs_res = await direct.get(
            f"{proxy_origin}/redirect-backslash", headers={"Cookie": cookie_hdr}
        )
        assert bs_res.status_code == 403
        assert "location" not in bs_res.headers


async def test_concurrent_sessions_isolated_cookies_and_vite_query_and_csp(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    app = create_app(repo, allow_dev_origin=True)
    headers = dict(DESKTOP_HEADERS)
    async with (
        run_mock_upstream() as up1,
        run_mock_upstream() as up2,
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as api,
        AsyncClient(follow_redirects=False, trust_env=False) as shared_browser,
    ):
        ws_id = (await api.get("/api/health")).json()["active_workspace_id"]
        s1 = (
            await api.post(
                f"/api/workspaces/{ws_id}/preview/sessions",
                headers=headers,
                json={"target_url": up1.origin},
            )
        ).json()
        s2 = (
            await api.post(
                f"/api/workspaces/{ws_id}/preview/sessions",
                headers=headers,
                json={"target_url": up2.origin},
            )
        ).json()
        p1 = int(urlsplit(str(s1["proxy_origin"])).port or 0)
        p2 = int(urlsplit(str(s2["proxy_origin"])).port or 0)
        assert p1 != p2

        r1 = await shared_browser.get(s1["proxy_url"])
        r2 = await shared_browser.get(s2["proxy_url"])
        assert f"{AUTH_COOKIE_NAME}_{p1}=" in r1.headers["set-cookie"]
        assert f"{AUTH_COOKIE_NAME}_{p2}=" in r2.headers["set-cookie"]

        # Shared cookie jar keeps BOTH per-port cookies simultaneously without overwriting!
        assert (await shared_browser.get(f"{s1['proxy_origin']}/")).status_code == 200
        assert (await shared_browser.get(f"{s2['proxy_origin']}/")).status_code == 200
        assert AUTH_COOKIE_NAME not in up1.seen_http_cookies[-1]
        assert AUTH_COOKIE_NAME not in up2.seen_http_cookies[-1]

        # Vite bare flag query ?raw must be forwarded verbatim without trailing '='.
        q_res = await shared_browser.get(f"{s1['proxy_origin']}/api/data?raw")
        assert q_res.status_code == 200 and q_res.json()["qs"] == "raw"

        # 204 and 304 text/html responses must NOT receive bridge <script> injection.
        res_204 = await shared_browser.get(f"{s1['proxy_origin']}/status-204")
        assert res_204.status_code == 204 and res_204.content == b""
        res_304 = await shared_browser.get(f"{s1['proxy_origin']}/status-304")
        assert res_304.status_code == 304 and res_304.content == b""

        # Multi-policy CSP strips frame-ancestors from every policy and appends script sha256 hash.
        csp_res = await shared_browser.get(f"{s1['proxy_origin']}/multi-csp")
        assert csp_res.status_code == 200 and BRIDGE_MARKER in csp_res.text
        csp = csp_res.headers.get("content-security-policy", "")
        assert "frame-ancestors" not in csp
        assert "'sha256-" in csp
        assert "default-src 'self'" in csp and "script-src 'self'" in csp


async def test_ws_origin_enforcement_and_bridge_ping_pong_guard(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    app = create_app(repo, allow_dev_origin=True)
    headers = dict(DESKTOP_HEADERS)
    async with (
        run_mock_upstream() as upstream,
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as api,
    ):
        ws_id = (await api.get("/api/health")).json()["active_workspace_id"]
        info = (
            await api.post(
                f"/api/workspaces/{ws_id}/preview/sessions",
                headers=headers,
                json={"target_url": upstream.origin},
            )
        ).json()
        proxy_origin = str(info["proxy_origin"])
        port = int(urlsplit(proxy_origin).port or 0)
        auth_token = parse_qs(urlsplit(str(info["proxy_url"])).query)["__harness_preview_token"][0]
        cookie_hdr = {"Cookie": f"{AUTH_COOKIE_NAME}_{port}={auth_token}"}
        ws_url = "ws://" + proxy_origin.removeprefix("http://") + "/hmr"

        for bad_origin in (None, Origin("null"), Origin("http://127.0.0.1:9999")):
            with pytest.raises((InvalidStatus, ConnectionClosed)):
                async with ws_connect(
                    ws_url, origin=bad_origin, additional_headers=cookie_hdr, proxy=None
                ):
                    pass

        async with ws_connect(
            ws_url, origin=Origin(proxy_origin), additional_headers=cookie_hdr, proxy=None
        ) as ws:
            await ws.send("ok")
            assert await ws.recv() == "hmr:ok"

    # Direct ASGI verification that mismatched Origin closes with 1008 even with valid cookie.
    async with httpx.AsyncClient(trust_env=False) as dummy:
        asgi = build_proxy_asgi_app(
            ProxyServerConfig(
                upstream_origin="http://127.0.0.1:9999",
                upstream_host_header="127.0.0.1:9999",
                proxy_origin="http://127.0.0.1:9998",
                session_token="tok",
                bridge_script_tag="",
                client=dummy,
                auth_cookie_name=f"{AUTH_COOKIE_NAME}_9998",
            )
        )
        for bad_hdrs in (
            [(b"cookie", f"{AUTH_COOKIE_NAME}_9998=tok".encode())],
            [(b"origin", b"null"), (b"cookie", f"{AUTH_COOKIE_NAME}_9998=tok".encode())],
            [
                (b"origin", b"http://127.0.0.1:9999"),
                (b"cookie", f"{AUTH_COOKIE_NAME}_9998=tok".encode()),
            ],
        ):
            sent: list[dict[str, object]] = []

            async def _recv() -> dict[str, object]:
                return {"type": "websocket.connect"}

            async def _send(msg: Mapping[str, object], out: list[dict[str, object]] = sent) -> None:
                out.append(dict(msg))

            scope: dict[str, object] = {
                "type": "websocket",
                "path": "/hmr",
                "headers": bad_hdrs,
                "query_string": b"",
            }
            await asgi(scope, _recv, _send)
            assert sent == [{"type": "websocket.close", "code": 1008, "reason": "Forbidden"}]

    js = build_design_mode_bridge_js("tok", ("http://localhost:5173",))
    assert "announcedReady" in js and "inConsoleHook" in js and "isConnected" in js
