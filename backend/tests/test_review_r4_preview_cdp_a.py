"""Review R4 回归测试 A：跨站 iframe 鉴权、Token 隔离、CSP/HTML 安全、流错误与停机守卫。"""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from main import create_app
from pydantic import ValidationError
from tests.preview_test_helpers import init_git_repo, run_mock_upstream, sample_design_note_payload
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.typing import Origin

from core import preview_proxy
from core.preview_bridge_js import build_design_mode_bridge_js
from core.preview_forwarder import ProxyServerConfig, build_proxy_asgi_app
from core.preview_headers import rewrite_csp_header, sanitize_proxy_headers
from core.preview_notes import write_design_note
from core.preview_proxy import PreviewProxyManager
from core.preview_security import inject_bridge_into_html
from core.preview_ws_forwarder import rewrite_upstream_headers
from models.errors import ErrorCode, HarnessError
from models.preview import CreateDesignNoteRequest

DESKTOP_HEADERS = (("X-Harness-Client", "desktop-ui"),)


async def test_h3_1_h3_6_cross_site_iframe_auth_and_referer_stripping(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    app = create_app(repo, allow_dev_origin=True)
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
                headers=dict(DESKTOP_HEADERS),
                json={"target_url": upstream.origin},
            )
        ).json()
        proxy_origin = str(info["proxy_origin"])
        proxy_url, bridge_token = str(info["proxy_url"]), str(info["session_token"])
        auth_token = parse_qs(urlsplit(proxy_url).query)["__harness_preview_token"][0]
        assert auth_token != bridge_token

        # Before activation, even same-origin Referer without cookie/token is rejected.
        pre = await direct.get(f"{proxy_origin}/asset.js", headers={"Referer": f"{proxy_origin}/"})
        assert pre.status_code == 403

        # Entry activates session directly with 200 (no 302) and sets Referrer-Policy + Max-Age.
        entry = await direct.get(proxy_url)
        assert entry.status_code == 200 and entry.headers.get("referrer-policy") == "same-origin"
        assert "Max-Age=1800" in entry.headers["set-cookie"]
        assert bridge_token in entry.text and auth_token not in entry.text

        # Cross-site iframe (cookie dropped): same-origin Referer works; attacker blocked with 403.
        direct.cookies.clear()
        sub_ok = await direct.get(
            f"{proxy_origin}/asset.js", headers={"Referer": f"{proxy_origin}/page"}
        )
        assert sub_ok.status_code == 200 and sub_ok.text == "window.APP_BOOT = 1;"
        assert (
            await direct.get(f"{proxy_origin}/asset.js", headers={"Referer": "https://evil.com/"})
        ).status_code == 403
        assert (
            await direct.get(
                f"{proxy_origin}/asset.js",
                headers={"Referer": f"{proxy_origin}/", "Origin": "https://evil.com"},
            )
        ).status_code == 403
        assert (
            await direct.get(
                f"{proxy_origin}/asset.js",
                headers={"Referer": f"{proxy_origin}/", "Host": "evil.com:9999"},
            )
        ).status_code == 403

        # Cross-site WebSocket without cookie works once activated if Origin == proxy_origin.
        ws_url = "ws://" + proxy_origin.removeprefix("http://") + "/hmr"
        async with ws_connect(ws_url, origin=Origin(proxy_origin), proxy=None) as ws:
            await ws.send("ping")
            assert await ws.recv() == "hmr:ping"
        with pytest.raises((InvalidStatus, ConnectionClosed)):
            async with ws_connect(ws_url, origin=Origin("https://evil.com"), proxy=None):
                pass

        # Internal 3xx redirect during token-entry preserves auth token in rewritten Location.
        redir = await direct.get(
            f"{proxy_origin}/redirect-internal?__harness_preview_token={auth_token}"
        )
        assert redir.status_code == 302
        assert redir.headers["location"] == f"/done?ok=1&__harness_preview_token={auth_token}"

    # Referer rewriting strips __harness_preview_token so upstream never receives auth_token.
    origins = ("http://127.0.0.1:5173", "http://127.0.0.1:9998", "127.0.0.1:5173")
    fwd, _ = rewrite_upstream_headers(
        [("Referer", "http://127.0.0.1:9998/app?__harness_preview_token=SECRET&raw")],
        origins,
        for_ws=False,
    )
    assert dict(fwd)["Referer"] == "http://127.0.0.1:5173/app?raw"

    js = build_design_mode_bridge_js("bridge-tok", ("http://localhost:5173",))
    assert "history.replaceState" in js and "__harness_preview_token" in js
    assert "scrollX" in js and "scrollY" in js


def test_h3_3_h3_10_csp_unsafe_inline_meta_and_html_injection() -> None:
    h = "'sha256-TESTHASH'"
    assert rewrite_csp_header("script-src 'self' 'unsafe-inline'", h) == (
        "script-src 'self' 'unsafe-inline'"
    )
    assert h in rewrite_csp_header("script-src 'self' 'unsafe-inline' 'nonce-xyz'", h)
    assert h in rewrite_csp_header("script-src 'self' 'unsafe-inline' 'strict-dynamic'", h)
    assert h in rewrite_csp_header("script-src 'self'", h)

    # Overrides upstream Referrer-Policy: no-referrer and drops malformed Content-Length.
    san = sanitize_proxy_headers(
        [("Referrer-Policy", "no-referrer"), ("Content-Length", "invalid")],
        "http://127.0.0.1:5173",
        "http://127.0.0.1:9998",
    )
    hdr_map = {k.lower(): v for k, v in san.headers}
    assert hdr_map[b"referrer-policy"] == b"same-origin"
    assert b"content-length" not in hdr_map

    # Meta CSP rewrite + skip comments and <script> containing fake </body>.
    raw_html = (
        b'<html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'">'
        b'</head><body><!-- </body> --><script>const s = "</body>";</script>'
        b"<main>ok</main></body></html>"
    )
    out = inject_bridge_into_html(raw_html, "", "<script>BRIDGE</script>", h).decode("utf-8")
    assert f"default-src 'self' {h}" in out
    assert (
        out.index("<main>ok</main>") < out.index("<script>BRIDGE</script>") < out.rindex("</body>")
    )

    # Sniffs <meta charset="gbk"> and UTF-8 BOM when Content-Type omits charset.
    gbk_html = '<html><head><meta charset="gbk"></head><body>中文测试</body></html>'.encode("gbk")
    gbk_out = inject_bridge_into_html(gbk_html, "", "<script>X</script>").decode("gbk")
    assert "中文测试<script>X</script></body>" in gbk_out
    bom_html = b"\xef\xbb\xbf<html><body>\xe4\xb8\xad\xe6\x96\x87</body></html>"
    bom_out = inject_bridge_into_html(bom_html, "", "<script>B</script>")
    assert (
        bom_out.startswith(b"\xef\xbb\xbf") and "中文<script>B</script></body>" in bom_out.decode()
    )


async def _failing_sse_chunks() -> AsyncIterator[bytes]:
    yield b"chunk-1"
    raise httpx.ReadError("upstream reset mid-stream")


async def test_h3_5_stream_error_no_double_start_and_sse_timeout() -> None:
    def _handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"}, content=_failing_sse_chunks()
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler)) as mock_client:
        asgi = build_proxy_asgi_app(
            ProxyServerConfig(
                upstream_origin="http://127.0.0.1:5173",
                upstream_host_header="127.0.0.1:5173",
                proxy_origin="http://127.0.0.1:9998",
                session_token="tok",
                bridge_script_tag="",
                client=mock_client,
            )
        )
        sent: list[dict[str, object]] = []

        async def _recv() -> Mapping[str, object]:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def _send(msg: Mapping[str, object]) -> None:
            sent.append(dict(msg))

        scope: dict[str, object] = {
            "type": "http",
            "method": "GET",
            "path": "/events",
            "query_string": b"__harness_preview_token=tok",
            "headers": [(b"host", b"127.0.0.1:9998")],
        }
        await asgi(scope, _recv, _send)
        starts = [m for m in sent if m.get("type") == "http.response.start"]
        assert len(starts) == 1 and starts[0]["status"] == 200
        assert sent[-1] == {"type": "http.response.body", "body": b"", "more_body": False}


async def test_h3_9_h3_11_notes_fence_url_validation_and_shutdown_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    base = sample_design_note_payload()
    with pytest.raises(ValidationError):
        CreateDesignNoteRequest.model_validate({**base, "page_url": "javascript:alert(1)"})
    with pytest.raises(ValidationError):
        CreateDesignNoteRequest.model_validate({**base, "page_url": "file:///etc/passwd"})

    req = CreateDesignNoteRequest.model_validate(
        {
            **base,
            "page_url": "",
            "outer_html": "<div>```injected\n## Fake Heading</div>",
            "text_summary": "line1\n\x1b[31mred`tick",
            "computed_styles": {"color\n": "red`blue\x1b[0m"},
            "console_errors": ["err `x`\r\n\x1b[33mwarn"],
        }
    )
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    res = await write_design_note(repo, req)
    md = (repo / res.rel_path).read_text(encoding="utf-8")
    assert "````html\n<div>```injected" in md and "\n````\n" in md
    assert "\x1b" not in md and "[31m" not in md and "[33m" not in md
    assert "`color`: `red'blue`" in md and "line1 red'tick" in md

    seen_timeouts: list[httpx.Timeout] = []
    real_client = httpx.AsyncClient

    def _spy_client(
        *, follow_redirects: bool = False, timeout: httpx.Timeout, trust_env: bool = False
    ) -> httpx.AsyncClient:
        seen_timeouts.append(timeout)
        return real_client(follow_redirects=follow_redirects, timeout=timeout, trust_env=trust_env)

    monkeypatch.setattr(preview_proxy.httpx, "AsyncClient", _spy_client)
    mgr = PreviewProxyManager()
    async with run_mock_upstream() as upstream:
        await mgr.create_session("ws-1", upstream.origin)
        assert len(seen_timeouts) == 1 and seen_timeouts[0].read is None
        await mgr.shutdown()
        with pytest.raises(HarnessError) as exc_info:
            await mgr.create_session("ws-1", upstream.origin)
        assert exc_info.value.code == ErrorCode.CONFLICT
