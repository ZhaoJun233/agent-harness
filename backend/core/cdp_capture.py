"""按需本机 Edge/Chrome CDP 局部截图与深度 Console/Network 错误采集编排。"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path
from uuid import uuid4

from pydantic import BaseModel, ConfigDict
from websockets.asyncio.client import connect as ws_connect

from core import cdp_browser
from core.cdp_client import CdpSession, discover_page_ws_url, write_capture_png_sync
from core.git_ops import ensure_harness_excluded
from core.runtime_guard import await_uninterruptible
from models.preview import CdpCaptureStatus, DesignBoundingRect, DesignViewport

MAX_CDP_WS_BYTES = 16 * 1024 * 1024
WS_OPEN_TIMEOUT_SEC = 5.0
WS_CLOSE_TIMEOUT_SEC = 1.0
MAX_VIEWPORT_DIM = 4096
MOBILE_MAX_WIDTH = 480
MAX_LOAD_WAIT_SEC = 8.0
LOAD_TIMEOUT_RATIO = 0.6
SETTLE_WAIT_SEC = 0.25


class CdpCaptureOutcome(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: CdpCaptureStatus
    screenshot_rel_path: str | None = None
    console_errors: tuple[str, ...] = ()
    network_errors: tuple[str, ...] = ()
    warning: str | None = None


class CdpCaptureRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    repo_root: Path
    target_url: str
    viewport: DesignViewport
    bounding_rect: DesignBoundingRect
    include_screenshot: bool = True
    include_logs: bool = True
    timeout_sec: float = 15.0
    blocked_ports: frozenset[int] = frozenset()


async def _run_cdp_session(ws_url: str, req: CdpCaptureRequest) -> CdpCaptureOutcome:
    async with ws_connect(
        ws_url,
        proxy=None,
        max_size=MAX_CDP_WS_BYTES,
        open_timeout=WS_OPEN_TIMEOUT_SEC,
        close_timeout=WS_CLOSE_TIMEOUT_SEC,
    ) as ws:
        cdp = CdpSession(ws, req.blocked_ports)
        for domain in ("Page.enable", "Runtime.enable", "Network.enable"):
            await cdp.call(domain)
        await cdp.call("Fetch.enable", {"patterns": [{"urlPattern": "*"}]})
        if req.viewport.width > 0 and req.viewport.height > 0:
            await cdp.call(
                "Emulation.setDeviceMetricsOverride",
                {
                    "width": min(req.viewport.width, MAX_VIEWPORT_DIM),
                    "height": min(req.viewport.height, MAX_VIEWPORT_DIM),
                    "deviceScaleFactor": 1,
                    "mobile": req.viewport.width <= MOBILE_MAX_WIDTH,
                },
            )
        nav = await cdp.call("Page.navigate", {"url": req.target_url})
        if nav_err := nav.get("errorText"):
            raise RuntimeError(f"Page navigation failed: {nav_err}")
        await cdp.pump_events(min(MAX_LOAD_WAIT_SEC, req.timeout_sec * LOAD_TIMEOUT_RATIO), True)
        await cdp.pump_events(SETTLE_WAIT_SEC, False)
        rel_path: str | None = None
        if req.include_screenshot:
            png_bytes = await cdp.capture_png(req.bounding_rect)
            await ensure_harness_excluded(req.repo_root)
            cap_id = f"cap-{uuid4().hex[:12]}"
            await asyncio.to_thread(write_capture_png_sync, req.repo_root, cap_id, png_bytes)
            rel_path = f".harness/design-captures/{cap_id}.png"
        return CdpCaptureOutcome(
            status="captured",
            screenshot_rel_path=rel_path,
            console_errors=tuple(cdp.console_errors) if req.include_logs else (),
            network_errors=tuple(cdp.network_errors) if req.include_logs else (),
        )


async def _cleanup_resources(
    proc: asyncio.subprocess.Process | None, user_data_dir: Path | None
) -> None:
    try:
        with suppress(OSError):
            await cdp_browser.terminate_browser_tree(proc)
    finally:
        with suppress(OSError):
            await cdp_browser.cleanup_temp_dir(user_data_dir)


async def _run_with_browser(
    binary: cdp_browser.BrowserBinary, req: CdpCaptureRequest
) -> CdpCaptureOutcome:
    user_data_dir: Path | None = None
    proc: asyncio.subprocess.Process | None = None
    try:
        user_data_dir = await cdp_browser.create_temp_user_data_dir()
        proc = await cdp_browser.launch_headless_browser(binary, user_data_dir)
        port = await cdp_browser.read_devtools_port(user_data_dir, proc)
        ws_url = await discover_page_ws_url(port)
        return await _run_cdp_session(ws_url, req)
    finally:
        await await_uninterruptible(_cleanup_resources(proc, user_data_dir))


async def _run_bounded(
    binary: cdp_browser.BrowserBinary,
    req: CdpCaptureRequest,
    semaphore: asyncio.Semaphore | None,
) -> CdpCaptureOutcome:
    async with asyncio.timeout(req.timeout_sec):
        if semaphore is None:
            return await _run_with_browser(binary, req)
        await semaphore.acquire()
        try:
            return await _run_with_browser(binary, req)
        finally:
            semaphore.release()


async def capture_design_context(
    req: CdpCaptureRequest, semaphore: asyncio.Semaphore | None = None
) -> CdpCaptureOutcome:
    binary = await asyncio.to_thread(cdp_browser.detect_local_browser_sync)
    if binary is None:
        return CdpCaptureOutcome(
            status="unavailable",
            warning="No local Edge/Chrome/Chromium binary detected; saved text-only design note.",
        )
    try:
        return await _run_bounded(binary, req, semaphore)
    except asyncio.CancelledError:
        raise
    except TimeoutError:
        return CdpCaptureOutcome(
            status="failed",
            warning=(
                f"CDP capture timed out after {req.timeout_sec:.0f}s; saved text-only design note."
            ),
        )
    except Exception as exc:
        return CdpCaptureOutcome(
            status="failed",
            warning=f"CDP capture failed ({type(exc).__name__}); saved text-only design note.",
        )
