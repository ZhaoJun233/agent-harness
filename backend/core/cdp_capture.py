"""按需本机 Edge/Chrome CDP 局部截图与深度 Console/Network 错误采集编排。"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field
from websockets.asyncio.client import connect as ws_connect

from core import cdp_browser
from core.capture_scope import capture_network
from core.cdp_client import CdpSession, discover_page_ws_url, write_capture_png_sync
from core.cdp_helpers import validate_capture_png
from core.git_ops import ensure_harness_excluded
from core.preview_security import validate_loopback_target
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
    png: bytes | None = Field(default=None, exclude=True, repr=False)
    console_errors: tuple[str, ...] = ()
    network_errors: tuple[str, ...] = ()
    warning: str | None = None


class CdpCaptureRequest(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    repo_root: Path
    target_url: str
    viewport: DesignViewport
    bounding_rect: DesignBoundingRect
    include_screenshot: bool = True
    include_logs: bool = True
    timeout_sec: float = 15.0
    blocked_ports: frozenset[int] = frozenset()
    get_blocked_ports: Callable[[], frozenset[int]] | None = None
    reserve_debugger: Callable[[int], Callable[[], None]] | None = None
    defer_publish: bool = False
    scroll_x: int = 0
    scroll_y: int = 0


async def _scroll_to_offset(cdp: CdpSession, scroll_x: int, scroll_y: int) -> None:
    if scroll_x <= 0 and scroll_y <= 0:
        return
    expr = (
        f"new Promise(r => {{ window.scrollTo({scroll_x}, {scroll_y}); "
        "requestAnimationFrame(() => requestAnimationFrame(() => r(true))); })"
    )
    await cdp.call(
        "Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}
    )


async def _run_cdp_session(
    ws_url: str, req: CdpCaptureRequest, blocked_ports: frozenset[int]
) -> CdpCaptureOutcome:
    async with ws_connect(
        ws_url,
        proxy=None,
        max_size=MAX_CDP_WS_BYTES,
        open_timeout=WS_OPEN_TIMEOUT_SEC,
        close_timeout=WS_CLOSE_TIMEOUT_SEC,
    ) as ws:
        cdp = CdpSession(
            ws, blocked_ports, validate_loopback_target(req.target_url, blocked_ports).origin
        )
        for domain in ("Page.enable", "Runtime.enable", "Network.enable"):
            await cdp.call(domain)
        await cdp.call("Fetch.enable", {"patterns": [{"urlPattern": "*"}]})
        await cdp.call(
            "Target.setAutoAttach",
            {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True},
        )
        emulated_vp: DesignViewport | None = None
        if req.viewport.width > 0 and req.viewport.height > 0:
            emulated_vp = DesignViewport(
                width=min(req.viewport.width, MAX_VIEWPORT_DIM),
                height=min(req.viewport.height, MAX_VIEWPORT_DIM),
            )
            await cdp.call(
                "Emulation.setDeviceMetricsOverride",
                {
                    "width": emulated_vp.width,
                    "height": emulated_vp.height,
                    "deviceScaleFactor": 1,
                    "mobile": req.viewport.width <= MOBILE_MAX_WIDTH,
                },
            )
        cdp.reset_load_state()
        nav = await cdp.call("Page.navigate", {"url": req.target_url})
        if nav_err := nav.get("errorText"):
            raise RuntimeError(f"Page navigation failed: {nav_err}")
        await cdp.pump_events(min(MAX_LOAD_WAIT_SEC, req.timeout_sec * LOAD_TIMEOUT_RATIO), True)
        await _scroll_to_offset(cdp, req.scroll_x, req.scroll_y)
        await cdp.pump_events(SETTLE_WAIT_SEC, False)
        rel_path: str | None = None
        png_bytes = None
        if req.include_screenshot:
            png_bytes = await cdp.capture_png(req.bounding_rect)
            validate_capture_png(png_bytes)
            cap_id = f"cap-{uuid4().hex[:12]}"
            if not req.defer_publish:
                await ensure_harness_excluded(req.repo_root)
                await asyncio.to_thread(write_capture_png_sync, req.repo_root, cap_id, png_bytes)
            rel_path = f".harness/design-captures/{cap_id}.png"
        return CdpCaptureOutcome(
            status="captured",
            screenshot_rel_path=rel_path,
            png=png_bytes if req.defer_publish else None,
            console_errors=tuple(cdp.console_errors) if req.include_logs else (),
            network_errors=tuple(cdp.network_errors) if req.include_logs else (),
        )


async def _cleanup_resources(
    proc: cdp_browser.BrowserProcess | None, user_data_dir: Path | None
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
    proc: cdp_browser.BrowserProcess | None = None
    release = None
    try:
        user_data_dir = await cdp_browser.create_temp_user_data_dir()
        proc = await cdp_browser.launch_headless_browser(binary, user_data_dir)
        port = await cdp_browser.read_devtools_port(user_data_dir, proc.process)
        release = req.reserve_debugger(port) if req.reserve_debugger else None
        dynamic: frozenset[int] = (
            req.get_blocked_ports() if req.get_blocked_ports is not None else frozenset()
        )
        effective_blocked = req.blocked_ports | dynamic | frozenset({port})
        validate_loopback_target(req.target_url, effective_blocked)
        ws_url = await discover_page_ws_url(port)
        return await _run_cdp_session(ws_url, req, effective_blocked)
    finally:
        try:
            await await_uninterruptible(_cleanup_resources(proc, user_data_dir))
        finally:
            if release:
                release()


async def _run_bounded(
    binary: cdp_browser.BrowserBinary,
    req: CdpCaptureRequest,
    semaphore: asyncio.Semaphore | None,
) -> CdpCaptureOutcome:
    async with asyncio.timeout(req.timeout_sec):
        if semaphore is None:
            semaphore = asyncio.Semaphore(1)
        async with semaphore:
            target = validate_loopback_target(req.target_url, req.blocked_ports)
            with capture_network(target.origin) as network_args:
                return await _run_with_browser(
                    binary.model_copy(update={"network_args": network_args}), req
                )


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
