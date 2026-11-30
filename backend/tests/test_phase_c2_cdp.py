"""Phase C2 集成与安全加固回归测试（探测、降级、SSRF、Fetch 拦截、并发超时与真实 CDP）。"""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import cast

import pytest
from httpx import ASGITransport, AsyncClient, Response
from main import create_app
from PIL import Image
from tests.preview_test_helpers import init_git_repo, run_mock_upstream, sample_design_note_payload

from core import cdp_browser, design_note_service
from core.cdp_capture import CdpCaptureOutcome, CdpCaptureRequest, capture_design_context
from core.cdp_client import CdpSession, write_capture_png_sync
from models.errors import ErrorCode, HarnessError
from models.preview import DesignBoundingRect, DesignViewport

DESKTOP_HEADERS = (("X-Harness-Client", "desktop-ui"),)
PNG_SIG = b"\x89PNG\r\n\x1a\n"


@asynccontextmanager
async def _api_env(tmp_path: Path) -> AsyncGenerator[tuple[Path, AsyncClient, str], None]:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    app = create_app(repo, api_port=18420, allow_dev_origin=True)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as api,
    ):
        ws_id = str((await api.get("/api/health")).json()["active_workspace_id"])
        yield repo, api, ws_id


async def _post_note(api: AsyncClient, ws_id: str, **overrides: object) -> Response:
    hdrs = dict(DESKTOP_HEADERS)
    return await api.post(
        f"/api/workspaces/{ws_id}/preview/design-note",
        headers=hdrs,
        json={**sample_design_note_payload(), **overrides},
    )


async def _create_session(api: AsyncClient, ws_id: str, target_url: str) -> dict[str, str]:
    url = f"/api/workspaces/{ws_id}/preview/sessions"
    res = await api.post(url, headers=dict(DESKTOP_HEADERS), json={"target_url": target_url})
    return cast(dict[str, str], res.json())


class _FakeCdpWs:
    def __init__(self, frames: list[dict[str, object]]) -> None:
        self._frames = list(frames)
        self.sent: list[dict[str, object]] = []

    async def send(self, message: str) -> None:
        self.sent.append(json.loads(message))

    async def recv(self) -> str:
        return (
            json.dumps(self._frames.pop(0)) if self._frames else (await asyncio.sleep(1.0) or "{}")
        )


def _paused_ev(req_id: str, url: str) -> dict[str, object]:
    p: dict[str, object] = {"requestId": req_id, "request": {"url": url}}
    return {"method": "Fetch.requestPaused", "params": p}


async def test_cdp_status_and_ssrf_protection(tmp_path: Path) -> None:
    async with _api_env(tmp_path) as (_repo, api, ws_id):
        url = f"/api/workspaces/{ws_id}/preview/cdp-status"
        res = await api.get(url, headers=dict(DESKTOP_HEADERS))
        assert res.status_code == 200 and isinstance(res.json()["available"], bool)
        if res.json()["available"]:
            assert res.json()["browser_name"] and res.json()["executable_path"]
        for bad_url in ("http://example.com/secret", "http://127.0.0.1:18420/api/health"):
            bad_res = await _post_note(api, ws_id, page_url=bad_url, include_screenshot=True)
            assert bad_res.status_code == 403 and bad_res.json()["code"] == "FORBIDDEN"


async def test_graceful_degradation_missing_and_failed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _api_env(tmp_path) as (repo, api, ws_id):
        monkeypatch.setattr(cdp_browser, "detect_local_browser_sync", lambda: None)
        res = await _post_note(api, ws_id, include_screenshot=True)
        body = res.json()
        assert res.status_code == 200 and body["capture_status"] == "unavailable"
        assert (
            body["capture_warning"]
            and body["screenshot_rel_path"] is None
            and (repo / body["rel_path"]).is_file()
        )

        fake_bin = cdp_browser.BrowserBinary(name="MockBrowser", path="/fake/browser")
        monkeypatch.setattr(cdp_browser, "detect_local_browser_sync", lambda: fake_bin)

        async def _boom(_b: cdp_browser.BrowserBinary, _d: Path) -> asyncio.subprocess.Process:
            raise RuntimeError("secret C:\\Users\\alice\\token")

        monkeypatch.setattr(cdp_browser, "launch_headless_browser", _boom)
        res2 = await _post_note(api, ws_id, include_screenshot=True)
        body2 = res2.json()
        assert res2.status_code == 200 and body2["capture_status"] == "failed"
        assert "RuntimeError" in str(body2["capture_warning"])
        assert "alice" not in str(body2["capture_warning"])
        assert (repo / body2["rel_path"]).is_file()


async def test_proxy_rewrite_utf8_query_and_markdown_sanitization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen_urls: list[str] = []

    async def _fake_capture(
        req: CdpCaptureRequest, _sem: asyncio.Semaphore | None = None
    ) -> CdpCaptureOutcome:
        seen_urls.append(req.target_url)
        return CdpCaptureOutcome(
            status="captured",
            screenshot_rel_path=".harness/design-captures/cap-123456789abc.png",
            console_errors=("[error] bad `code`\n\x1b[31minjected",),
            network_errors=("[Fetch] http://127.0.0.1/x: `err`\r\nline2",),
        )

    monkeypatch.setattr(design_note_service, "capture_design_context", _fake_capture)
    async with run_mock_upstream() as upstream, _api_env(tmp_path) as (repo, api, ws_id):
        sess = await _create_session(api, ws_id, upstream.origin)
        tok = sess["session_token"]
        page_url = f"{sess['proxy_origin']}/settings?__harness_preview_token={tok}&q=中文#/settings"
        opts = {"page_url": page_url, "session_id": sess["session_id"]}
        res = await _post_note(api, ws_id, **opts, include_screenshot=True, include_cdp_logs=True)
        assert res.status_code == 200
        body = res.json()
        assert seen_urls == [f"{upstream.origin}/settings?q=%E4%B8%AD%E6%96%87#/settings"]
        shot = ".harness/design-captures/cap-123456789abc.png"
        assert shot in body["terminal_prompt"] and shot in body["task_prompt"]
        md = (repo / body["rel_path"]).read_text(encoding="utf-8")
        assert "## Visual Screenshot (CDP)" in md and "## CDP Console & Network Logs" in md
        assert "- [console] `[error] bad 'code' injected`" in md
        assert "\x1b" not in md and "[31m" not in md
        assert "- [network] `[Fetch] http://127.0.0.1/x: 'err' line2`" in md


async def test_junction_guard_semaphore_timeout_and_fetch_ssrf(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)

    def _is_junction(path: Path | str) -> bool:
        return Path(path).name == "design-captures"

    monkeypatch.setattr(os.path, "isjunction", _is_junction, raising=False)
    with pytest.raises(HarnessError) as exc_info:
        write_capture_png_sync(repo, "cap-111111111111", PNG_SIG + b"abc")
    assert exc_info.value.code == ErrorCode.FORBIDDEN and exc_info.value.status_code == 403

    fake_bin = cdp_browser.BrowserBinary(name="MockBrowser", path="/fake/browser")
    monkeypatch.setattr(cdp_browser, "detect_local_browser_sync", lambda: fake_bin)
    sem = asyncio.Semaphore(1)
    await sem.acquire()
    req = CdpCaptureRequest(
        repo_root=repo,
        target_url="http://127.0.0.1:5173/",
        viewport=DesignViewport(width=800, height=600),
        bounding_rect=DesignBoundingRect(x=0, y=0, width=10, height=10),
        timeout_sec=0.15,
    )
    outcome = await capture_design_context(req, sem)
    sem.release()
    assert outcome.status == "failed" and "timed out" in str(outcome.warning)
    frames: list[dict[str, object]] = [
        _paused_ev("r1", "http://127.0.0.1:5173/ok"),
        _paused_ev("r2", "http://169.254.169.254/latest/meta-data/"),
        _paused_ev("r3", "http://127.0.0.1:18420/api/health"),
        {"method": "Runtime.exceptionThrown", "params": {"exceptionDetails": {"text": "Boom"}}},
        {"method": "Page.loadEventFired", "params": {}},
    ]
    fake_ws = _FakeCdpWs(frames)
    session = CdpSession(fake_ws, blocked_ports=frozenset({18420}))
    await session.pump_events(0.5, stop_on_load=True)
    actions = {
        str(cast(dict[str, object], m["params"])["requestId"]): m["method"] for m in fake_ws.sent
    }
    assert actions == {
        "r1": "Fetch.continueRequest",
        "r2": "Fetch.failRequest",
        "r3": "Fetch.failRequest",
    }
    assert any("Boom" in item for item in session.console_errors)


async def test_real_local_browser_cdp_smoke(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if cdp_browser.detect_local_browser_sync() is None:
        pytest.skip("No local Edge/Chrome/Chromium binary installed")
    tracked_dirs: list[Path] = []
    tracked_procs: list[cdp_browser.BrowserProcess] = []
    orig_mkdtemp = cdp_browser.create_temp_user_data_dir
    orig_launch = cdp_browser.launch_headless_browser

    async def _spy_mkdtemp() -> Path:
        tracked_dirs.append(await orig_mkdtemp())
        return tracked_dirs[-1]

    async def _spy_launch(b: cdp_browser.BrowserBinary, d: Path) -> cdp_browser.BrowserProcess:
        tracked_procs.append(await orig_launch(b, d))
        return tracked_procs[-1]

    monkeypatch.setattr(cdp_browser, "create_temp_user_data_dir", _spy_mkdtemp)
    monkeypatch.setattr(cdp_browser, "launch_headless_browser", _spy_launch)
    async with run_mock_upstream() as upstream, _api_env(tmp_path) as (repo, api, ws_id):
        sess = await _create_session(api, ws_id, f"{upstream.origin}/cdp-smoke?x=1#/settings")
        assert sess["proxy_url"].endswith("#/settings")
        rect = {"x": 24.0, "y": 24.0, "width": 140.0, "height": 44.0}
        res = await _post_note(
            api,
            ws_id,
            page_url=f"{sess['proxy_origin']}/cdp-smoke",
            session_id=sess["session_id"],
            bounding_rect=rect,
            scroll_y=900,
            include_screenshot=True,
            include_cdp_logs=True,
        )
        assert res.status_code == 200
        body = res.json()
        shot_rel = str(body["screenshot_rel_path"])
        assert body["capture_status"] == "captured" and shot_rel.startswith(
            ".harness/design-captures/cap-"
        ), body
        assert (repo / shot_rel).read_bytes().startswith(PNG_SIG)
        with Image.open(repo / shot_rel) as image:
            assert image.convert("RGB").getpixel((30, 30)) == (225, 29, 72)
        assert any("cdp-boom" in item for item in body["cdp_console_errors"])
    assert len(tracked_procs) == 1 and tracked_procs[0].process.returncode is not None
    assert len(tracked_dirs) == 1 and not tracked_dirs[0].exists()
