"""Phase C1 集成测试：SSRF 白名单、透明 HTTP/WS 代理、桥接注入、限额回收与批注落盘。"""

from __future__ import annotations

from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from httpx import ASGITransport, AsyncClient
from main import create_app
from tests.preview_test_helpers import (
    assert_unauth_ws_closes_1008,
    init_git_repo,
    is_port_open,
    run_mock_upstream,
    sample_design_note_payload,
)
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.typing import Origin

from core import preview_security
from core.preview_bridge_js import BRIDGE_MARKER
from core.preview_security import AUTH_COOKIE_NAME, probe_local_dev_ports

DESKTOP_HEADERS = (("X-Harness-Client", "desktop-ui"),)


async def test_ssrf_whitelist_and_blocked_ports(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    app = create_app(repo, api_port=18420, allow_dev_origin=True)
    headers = dict(DESKTOP_HEADERS)
    bad_urls = (
        "http://example.com:80/",
        "http://192.168.1.1:3000/",
        "file:///etc/passwd",
        "https://127.0.0.1:3000/",
        "http://user:pass@127.0.0.1:3000/",
        "http://127.0.0.1:18420/",
        "http://127.0.0.1/",
        "http://127.0.0.1:3000/\r\ninjected",
    )
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws_id = (await client.get("/api/health")).json()["active_workspace_id"]
        for bad_url in bad_urls:
            res = await client.post(
                f"/api/workspaces/{ws_id}/preview/sessions",
                headers=headers,
                json={"target_url": bad_url},
            )
            assert res.status_code == 403, f"Expected 403 for {bad_url}, got {res.status_code}"
            assert res.json()["code"] == "FORBIDDEN"


async def test_transparent_http_proxy_auth_injection_and_redirects(tmp_path: Path) -> None:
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
        created = await api.post(
            f"/api/workspaces/{ws_id}/preview/sessions",
            headers=headers,
            json={"target_url": f"{upstream.origin}/?view=home"},
        )
        assert created.status_code == 200
        info = created.json()
        proxy_origin = str(info["proxy_origin"])
        proxy_url, bridge_token = str(info["proxy_url"]), str(info["session_token"])
        auth_token = parse_qs(urlsplit(proxy_url).query)["__harness_preview_token"][0]
        assert auth_token != bridge_token
        cookie_name = f"{AUTH_COOKIE_NAME}_{urlsplit(proxy_origin).port or 0}"

        assert (await direct.get(f"{proxy_origin}/")).status_code == 403
        assert (await direct.get(f"{proxy_origin}/?__harness_preview_token=bad")).status_code == 403
        bad_url = f"{proxy_origin}/?__harness_preview_token={bridge_token}"
        assert (await direct.get(bad_url)).status_code == 403

        auth_res = await direct.get(proxy_url)
        assert auth_res.status_code == 200
        set_cookie = auth_res.headers["set-cookie"]
        assert f"{cookie_name}={auth_token}" in set_cookie and "Max-Age=1800" in set_cookie
        assert "HttpOnly" in set_cookie and "SameSite=Lax" in set_cookie
        assert auth_res.headers.get("referrer-policy") == "same-origin"
        assert BRIDGE_MARKER in auth_res.text and bridge_token in auth_res.text
        assert auth_token not in auth_res.text

        cookie_header = f"{cookie_name}={auth_token}; app_sid=keepme"
        html_res = await direct.get(f"{proxy_origin}/", headers={"Cookie": cookie_header})
        assert html_res.status_code == 200 and "x-frame-options" not in html_res.headers
        csp = html_res.headers.get("content-security-policy", "")
        assert "frame-ancestors" not in csp and "default-src 'self'" in csp
        assert BRIDGE_MARKER in html_res.text and bridge_token in html_res.text
        assert auth_token not in html_res.text
        assert AUTH_COOKIE_NAME not in upstream.seen_http_cookies[-1]
        assert "app_sid=keepme" in upstream.seen_http_cookies[-1]

        json_res = await direct.get(f"{proxy_origin}/api/data", headers={"Cookie": cookie_header})
        assert json_res.status_code == 200 and json_res.json()["ok"] is True
        assert BRIDGE_MARKER not in json_res.text
        js_res = await direct.get(f"{proxy_origin}/asset.js", headers={"Cookie": cookie_header})
        assert js_res.status_code == 200 and js_res.text == "window.APP_BOOT = 1;"

        int_redir = await direct.get(
            f"{proxy_origin}/redirect-internal", headers={"Cookie": cookie_header}
        )
        assert int_redir.status_code == 302 and int_redir.headers["location"] == "/done?ok=1"
        evil_redir = await direct.get(
            f"{proxy_origin}/redirect-evil", headers={"Cookie": cookie_header}
        )
        assert evil_redir.status_code == 403 and "location" not in evil_redir.headers


async def test_websocket_hmr_proxy_auth_and_forwarding(tmp_path: Path) -> None:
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
        proxy_port = int(urlsplit(proxy_origin).port or 0)
        cookie_name = f"{AUTH_COOKIE_NAME}_{proxy_port}"
        ws_url = "ws://" + proxy_origin.removeprefix("http://") + "/hmr"
        auth_token = parse_qs(urlsplit(str(info["proxy_url"])).query)["__harness_preview_token"][0]

        with pytest.raises((InvalidStatus, ConnectionClosed)):
            async with ws_connect(ws_url, proxy=None):
                pass

        cookie = f"{cookie_name}={auth_token}; hmr_cookie=yes"
        async with ws_connect(
            ws_url, origin=Origin(proxy_origin), additional_headers={"Cookie": cookie}, proxy=None
        ) as ws:
            await ws.send("reload")
            assert await ws.recv() == "hmr:reload"
            await ws.send(b"\x01\x02")
            assert await ws.recv() == b"bin:\x01\x02"
        assert AUTH_COOKIE_NAME not in upstream.seen_ws_cookies[-1]
        assert "hmr_cookie=yes" in upstream.seen_ws_cookies[-1]
    await assert_unauth_ws_closes_1008()


async def test_session_limits_cleanup_and_ports_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo_a, repo_b = tmp_path / "repo_a", tmp_path / "repo_b"
    await init_git_repo(repo_a)
    await init_git_repo(repo_b)
    app = create_app(repo_a, allow_dev_origin=True)
    headers = dict(DESKTOP_HEADERS)
    async with (
        run_mock_upstream() as upstream,
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as api,
    ):
        ws_a = (await api.get("/api/health")).json()["active_workspace_id"]
        ws_b = (
            await api.post("/api/workspaces", headers=headers, json={"repo_root": str(repo_b)})
        ).json()["active_workspace_id"]

        monkeypatch.setattr(preview_security, "COMMON_DEV_PORTS", ((upstream.port, "Mock Dev"),))
        ports_res = await api.get(f"/api/workspaces/{ws_a}/preview/ports", headers=headers)
        assert ports_res.status_code == 200
        assert any(p["port"] == upstream.port for p in ports_res.json()["ports"])
        assert (await probe_local_dev_ports(frozenset({upstream.port}))).ports == ()

        created_ports: list[int] = []
        created_ids: list[str] = []
        for offset in range(4):
            res = await api.post(
                f"/api/workspaces/{ws_a}/preview/sessions",
                headers=headers,
                json={"target_url": f"http://127.0.0.1:{29000 + offset}/"},
            )
            assert res.status_code == 200
            data = res.json()
            created_ids.append(str(data["session_id"]))
            created_ports.append(int(urlsplit(str(data["proxy_origin"])).port or 0))

        reused = await api.post(
            f"/api/workspaces/{ws_a}/preview/sessions",
            headers=headers,
            json={"target_url": "http://127.0.0.1:29000/sub"},
        )
        assert reused.status_code == 200 and reused.json()["session_id"] == created_ids[0]
        fifth = await api.post(
            f"/api/workspaces/{ws_b}/preview/sessions",
            headers=headers,
            json={"target_url": "http://127.0.0.1:29099/"},
        )
        assert fifth.status_code == 409
        del_res = await api.delete(
            f"/api/workspaces/{ws_a}/preview/sessions/{created_ids[0]}", headers=headers
        )
        assert del_res.status_code == 200 and del_res.json()["closed"] is True
        assert not await is_port_open(created_ports[0])
        assert (await api.delete(f"/api/workspaces/{ws_a}", headers=headers)).status_code == 200
        for port in created_ports[1:]:
            assert not await is_port_open(port)


async def test_design_note_persistence_and_sanitization(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    app = create_app(repo, allow_dev_origin=True)
    headers = dict(DESKTOP_HEADERS)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as api,
    ):
        ws_id = (await api.get("/api/health")).json()["active_workspace_id"]
        res = await api.post(
            f"/api/workspaces/{ws_id}/preview/design-note",
            headers=headers,
            json=sample_design_note_payload(),
        )
        assert res.status_code == 200
        body = res.json()
        assert body["rel_path"].startswith(".harness/design-notes/dn-")
        content = (repo / body["rel_path"]).read_text(encoding="utf-8")
        assert "SaveButton" in content and "src/App.tsx:42:8" in content
        assert "paddingTop" in content and "TypeError" in content
        term_prompt = body["terminal_prompt"]
        assert (
            body["rel_path"] in term_prompt and "\n" not in term_prompt and "\r" not in term_prompt
        )
        assert all(ord(ch) >= 0x20 and not (0x7F <= ord(ch) <= 0x9F) for ch in term_prompt)
        assert len(body["task_title"]) <= 120 and body["rel_path"] in body["task_prompt"]
