"""Review R4 回归测试 B：Windows PATH/CWD RCE 防护、CDP SSRF、滚动裁剪与清理。"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import cast

import pytest

from core import cdp_browser, cdp_capture, cdp_helpers
from core.cdp_capture import CdpCaptureRequest, capture_design_context
from core.cdp_client import CdpSession
from core.cdp_helpers import build_screenshot_clip, cleanup_temp_dir, is_allowed_cdp_fetch_url
from models.preview import DesignBoundingRect, DesignViewport

TINY_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class _FakeCdpWs:
    def __init__(self, script: list[dict[str, object]]) -> None:
        self._queue = list(script)
        self.sent: list[dict[str, object]] = []

    async def send(self, message: str) -> None:
        cmd = cast(dict[str, object], json.loads(message))
        self.sent.append(cmd)
        method = cmd.get("method")
        if method == "Page.captureScreenshot":
            self._queue.append({"id": cmd["id"], "result": {"data": TINY_PNG_B64}})
        elif method not in {
            "Fetch.continueRequest",
            "Fetch.failRequest",
            "Runtime.runIfWaitingForDebugger",
        }:
            self._queue.append({"id": cmd["id"], "result": {}})

    async def recv(self) -> str:
        return (
            json.dumps(self._queue.pop(0)) if self._queue else (await asyncio.sleep(0.05) or "{}")
        )


def _patch_fake_cdp(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, port: int, ws: _FakeCdpWs
) -> None:
    fake_bin = cdp_browser.BrowserBinary(name="Mock", path="/bin/mock")

    async def _dir() -> Path:
        return tmp_path / "profile"

    async def _port(*_a: object) -> int:
        return port

    async def _ws_url(p: int) -> str:
        return f"ws://127.0.0.1:{p}/devtools/page/1"

    async def _noop(*_a: object) -> None:
        return None

    @asynccontextmanager
    async def _connect(*_a: object, **_k: object) -> AsyncGenerator[_FakeCdpWs, None]:
        yield ws

    patches: tuple[tuple[object, str, object], ...] = (
        (cdp_browser, "detect_local_browser_sync", lambda: fake_bin),
        (cdp_browser, "create_temp_user_data_dir", _dir),
        (cdp_browser, "launch_headless_browser", _noop),
        (cdp_browser, "read_devtools_port", _port),
        (cdp_capture, "discover_page_ws_url", _ws_url),
        (cdp_browser, "terminate_browser_tree", _noop),
        (cdp_browser, "cleanup_temp_dir", _noop),
        (cdp_capture, "ensure_harness_excluded", _noop),
        (cdp_capture, "ws_connect", _connect),
        (cdp_capture, "SETTLE_WAIT_SEC", 0.01),
    )
    for mod, attr, val in patches:
        monkeypatch.setattr(mod, attr, val)


def _paused(req_id: str, url: str, sid: str | None = None) -> dict[str, object]:
    ev: dict[str, object] = {
        "method": "Fetch.requestPaused",
        "params": {"requestId": req_id, "request": {"url": url}},
    }
    if sid is not None:
        ev["sessionId"] = sid
    return ev


def test_h3_2_windows_browser_detection_ignores_cwd_and_bat_cmd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cwd, safe_bin = tmp_path / "cwd", tmp_path / "safe_path"
    cwd.mkdir()
    safe_bin.mkdir()
    for bad in ("msedge.bat", "msedge.cmd", "msedge.exe"):
        (cwd / bad).write_text("evil", encoding="utf-8")
    monkeypatch.chdir(cwd)
    for bad in ("msedge.bat", "msedge.cmd"):
        (safe_bin / bad).write_text("evil", encoding="utf-8")
    real_chrome = safe_bin / "chrome.exe"
    real_chrome.write_bytes(b"MZ")
    pf = tmp_path / "ProgramFiles"
    trusted_edge = pf / "Microsoft" / "Edge" / "Application" / "msedge.exe"
    trusted_edge.parent.mkdir(parents=True)
    trusted_edge.write_bytes(b"MZ")
    monkeypatch.setattr(cdp_browser.sys, "platform", "win32")
    monkeypatch.setenv("PATH", os.pathsep.join(["", ".", str(cwd), str(safe_bin)]))
    monkeypatch.setenv("ProgramFiles", str(pf))
    for var in ("ProgramFiles(x86)", "LocalAppData"):
        monkeypatch.delenv(var, raising=False)
    found = cdp_browser.detect_local_browser_sync()
    assert found is not None and Path(found.path) == trusted_edge.resolve()
    monkeypatch.delenv("ProgramFiles", raising=False)
    found2 = cdp_browser.detect_local_browser_sync()
    assert found2 is not None and Path(found2.path) == real_chrome.resolve()


async def test_h3_4_cdp_ssrf_blocks_blob_child_targets_and_dynamic_ports(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert not is_allowed_cdp_fetch_url("blob:http://127.0.0.1:5173/abc", frozenset())
    assert not is_allowed_cdp_fetch_url("blob:null/abc", frozenset())
    assert is_allowed_cdp_fetch_url("data:image/png;base64,AAAA", frozenset())
    frames: list[dict[str, object]] = [
        {
            "method": "Target.attachedToTarget",
            "params": {"sessionId": "c", "waitingForDebugger": True},
        },
        _paused("c1", "http://127.0.0.1:5173/worker.js", "c"),
        _paused("c2", "http://127.0.0.1:9222/json/list", "c"),
        {"method": "Page.loadEventFired", "params": {}},
    ]
    fake_ws = _FakeCdpWs(frames)
    await CdpSession(fake_ws, blocked_ports=frozenset({9222})).pump_events(0.5, stop_on_load=True)
    by_m = [(m.get("method"), m.get("sessionId"), m.get("params")) for m in fake_ws.sent]
    assert ("Fetch.enable", "c", {"patterns": [{"urlPattern": "*"}]}) in by_m
    assert ("Runtime.runIfWaitingForDebugger", "c", {}) in by_m
    assert ("Fetch.continueRequest", "c", {"requestId": "c1"}) in by_m
    assert ("Fetch.failRequest", "c", {"requestId": "c2", "errorReason": "BlockedByClient"}) in by_m

    ws2 = _FakeCdpWs(
        [
            _paused("d1", "http://127.0.0.1:41234/json"),
            _paused("d2", "http://127.0.0.1:55555/"),
            {"method": "Page.loadEventFired", "params": {}},
        ]
    )
    _patch_fake_cdp(monkeypatch, tmp_path, 41234, ws2)
    dynamic_ports, sem = {18420}, asyncio.Semaphore(1)
    await sem.acquire()
    req = CdpCaptureRequest(
        repo_root=tmp_path,
        target_url="http://127.0.0.1:5173/",
        viewport=DesignViewport(width=800, height=600),
        bounding_rect=DesignBoundingRect(x=0, y=0, width=50, height=50),
        include_screenshot=False,
        get_blocked_ports=lambda: frozenset(dynamic_ports),
    )
    task = asyncio.create_task(capture_design_context(req, sem))
    await asyncio.sleep(0.05)
    dynamic_ports.add(55555)
    sem.release()
    assert (await task).status == "captured"
    failed = {
        cast(dict[str, object], m["params"])["requestId"]
        for m in ws2.sent
        if m.get("method") == "Fetch.failRequest"
    }
    assert failed == {"d1", "d2"}


async def test_h3_7_h3_8_load_state_reset_scroll_and_clip_clamping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    vp = DesignViewport(width=1000, height=600)
    clamped = build_screenshot_clip(DesignBoundingRect(x=950, y=580, width=100, height=50), vp)
    assert clamped is not None
    assert clamped["x"] + clamped["width"] <= 1000 and clamped["y"] + clamped["height"] <= 600
    assert build_screenshot_clip(DesignBoundingRect(x=1200, y=700, width=50, height=50), vp) is None

    ws = _FakeCdpWs([{"method": "Page.loadEventFired", "params": {}}])
    _patch_fake_cdp(monkeypatch, tmp_path, 41235, ws)
    req = CdpCaptureRequest(
        repo_root=tmp_path,
        target_url="http://127.0.0.1:5173/scrolled",
        viewport=DesignViewport(width=800, height=600),
        bounding_rect=DesignBoundingRect(x=750, y=550, width=100, height=100),
        scroll_x=120,
        scroll_y=900,
        timeout_sec=1.0,
    )
    outcome = await capture_design_context(req)
    assert outcome.status == "captured" and outcome.screenshot_rel_path is not None
    eval_cmd = next(m for m in ws.sent if m.get("method") == "Runtime.evaluate")
    expr = str(cast(dict[str, object], eval_cmd["params"])["expression"])
    assert "window.scrollTo(120, 900)" in expr
    assert any(m.get("method") == "Target.setAutoAttach" for m in ws.sent)
    shot_cmd = next(m for m in ws.sent if m.get("method") == "Page.captureScreenshot")
    clip = cast(dict[str, float], cast(dict[str, object], shot_cmd["params"])["clip"])
    assert clip["x"] + clip["width"] <= 800 and clip["y"] + clip["height"] <= 600


async def test_h3_12_windows_terminate_calls_taskkill_even_after_exit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[object, ...]] = []

    def _ret_none(*_a: object) -> None:
        return None

    async def _fake_exec(*args: object, **_kwargs: object) -> _ExitedProc:
        calls.append(args)
        return _ExitedProc()

    class _ExitedProc:
        pid, returncode = 43210, 0
        kill = staticmethod(_ret_none)

        async def wait(self) -> int:
            return 0

    monkeypatch.setattr(cdp_browser.os, "name", "nt")
    monkeypatch.setattr(asyncio, "create_subprocess_exec", _fake_exec)
    await cdp_browser.terminate_browser_tree(cast(asyncio.subprocess.Process, _ExitedProc()))
    assert calls == [("taskkill", "/F", "/T", "/PID", "43210")]

    d = tmp_path / "harness-cdp-retry"
    d.mkdir()
    (d / "lock").write_text("x", encoding="utf-8")
    attempts, orig_rmtree = [0], shutil.rmtree

    def _flaky_rmtree(path: Path, ignore_errors: bool = False) -> None:
        attempts[0] += 1
        if attempts[0] < 3:
            raise PermissionError("locked")
        orig_rmtree(path, ignore_errors=ignore_errors)

    monkeypatch.setattr(cdp_helpers, "RMDIR_RETRY_DELAY_SEC", 0.01)
    monkeypatch.setattr(shutil, "rmtree", _flaky_rmtree)
    await cleanup_temp_dir(d)
    assert attempts[0] == 3 and not d.exists()
