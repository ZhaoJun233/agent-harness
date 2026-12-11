"""CDP 辅助函数：PNG 原子安全落盘、DevTools 目标发现、Fetch SSRF 校验与事件格式化。"""

from __future__ import annotations

import asyncio
import shutil
import tempfile
from collections.abc import Mapping
from contextlib import suppress
from pathlib import Path
from typing import cast
from urllib.parse import urlsplit

import httpx

from core.design_artifacts import artifact_directory
from core.preview_security import validate_loopback_target
from models.errors import HarnessError
from models.preview import DesignBoundingRect, DesignViewport

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024
MAX_SCREENSHOT_B64_LEN = MAX_SCREENSHOT_BYTES * 4 // 3 + 4
MAX_CLIP_DIM = 8192.0
CLIP_PADDING_PX = 16.0
MAX_CDP_LOG_ITEM_LEN = 512
DISCOVER_ATTEMPTS = 40
DISCOVER_POLL_SEC = 0.05
CONSOLE_LOG_LEVELS = frozenset({"error", "warning"})
SAFE_INTERNAL_PREFIXES = ("about:blank#", "about:blank?", "data:")
RMDIR_RETRIES = 10
RMDIR_RETRY_DELAY_SEC = 0.15


def _mkdtemp_sync() -> Path:
    return Path(tempfile.mkdtemp(prefix="harness-cdp-"))


async def create_temp_user_data_dir() -> Path:
    return await asyncio.to_thread(_mkdtemp_sync)


def _rmtree_sync(path: Path) -> bool:
    if not path.exists():
        return True
    try:
        shutil.rmtree(path)
        return True
    except OSError:
        return False


async def cleanup_temp_dir(path: Path | None) -> None:
    if path is None:
        return
    for _ in range(RMDIR_RETRIES):
        if await asyncio.to_thread(_rmtree_sync, path):
            return
        await asyncio.sleep(RMDIR_RETRY_DELAY_SEC)
    await asyncio.to_thread(shutil.rmtree, path, True)


def validate_capture_png(png_bytes: bytes) -> None:
    if not png_bytes.startswith(PNG_SIGNATURE) or len(png_bytes) > MAX_SCREENSHOT_BYTES:
        raise ValueError("Invalid or oversized PNG payload from CDP")


def write_capture_png_sync(repo_root: Path, cap_id: str, png_bytes: bytes) -> None:
    validate_capture_png(png_bytes)
    with artifact_directory(repo_root, "design-captures") as directory:
        directory.publish(f"{cap_id}.png", png_bytes)


def _pick_loopback_ws(payload: object, port: int) -> str | None:
    items: list[object] = cast(list[object], payload) if isinstance(payload, list) else [payload]
    for raw in items:
        if not isinstance(raw, dict):
            continue
        entry = cast(dict[str, object], raw)
        ws_raw = entry.get("webSocketDebuggerUrl")
        if entry.get("type") != "page" or not isinstance(ws_raw, str):
            continue
        parsed = urlsplit(ws_raw)
        if (
            parsed.scheme == "ws"
            and parsed.hostname == "127.0.0.1"
            and parsed.port == port
            and parsed.path.startswith("/devtools/")
        ):
            return ws_raw
    return None


async def discover_page_ws_url(port: int) -> str:
    list_url = f"http://127.0.0.1:{port}/json/list"
    new_url = f"http://127.0.0.1:{port}/json/new?about:blank"
    async with httpx.AsyncClient(trust_env=False, proxy=None, timeout=3.0) as client:
        for attempt in range(DISCOVER_ATTEMPTS):
            with suppress(httpx.HTTPError, ValueError):
                if ws_url := _pick_loopback_ws((await client.get(list_url)).json(), port):
                    return ws_url
            if attempt == DISCOVER_ATTEMPTS // 2:
                with suppress(httpx.HTTPError, ValueError):
                    if ws_url := _pick_loopback_ws((await client.put(new_url)).json(), port):
                        return ws_url
            await asyncio.sleep(DISCOVER_POLL_SEC)
    raise RuntimeError("No loopback DevTools page target found")


def is_allowed_cdp_fetch_url(url: str, blocked_ports: frozenset[int]) -> bool:
    lowered = url.lower()
    if lowered == "about:blank" or lowered.startswith(SAFE_INTERNAL_PREFIXES):
        return True
    try:
        validate_loopback_target(url, blocked_ports)
    except HarnessError:
        return False
    return True


def build_screenshot_clip(
    rect: DesignBoundingRect, viewport: DesignViewport | None = None
) -> dict[str, float | int] | None:
    if rect.width <= 0 or rect.height <= 0:
        return None
    max_x = (
        min(MAX_CLIP_DIM, float(viewport.width))
        if viewport and viewport.width > 0
        else MAX_CLIP_DIM
    )
    max_y = (
        min(MAX_CLIP_DIM, float(viewport.height))
        if viewport and viewport.height > 0
        else MAX_CLIP_DIM
    )
    if rect.x >= max_x or rect.y >= max_y or rect.x + rect.width <= 0 or rect.y + rect.height <= 0:
        return None
    x1 = min(max_x, max(0.0, rect.x - CLIP_PADDING_PX))
    y1 = min(max_y, max(0.0, rect.y - CLIP_PADDING_PX))
    x2 = min(max_x, max(0.0, rect.x + rect.width + CLIP_PADDING_PX))
    y2 = min(max_y, max(0.0, rect.y + rect.height + CLIP_PADDING_PX))
    if x2 <= x1 or y2 <= y1:
        return None
    return {"x": x1, "y": y1, "width": x2 - x1, "height": y2 - y1, "scale": 1}


def format_console_event(params: Mapping[str, object]) -> str | None:
    level = params.get("type")
    if not isinstance(level, str) or level not in CONSOLE_LOG_LEVELS:
        return None
    raw_args = params.get("args")
    parts: list[str] = []
    if isinstance(raw_args, list):
        for item in cast(list[object], raw_args):
            if not isinstance(item, dict):
                continue
            obj = cast(dict[str, object], item)
            val = obj.get("value")
            text = str(val) if val is not None else str(obj.get("description") or "")
            if text:
                parts.append(text)
    body = " ".join(parts).strip() or "(empty)"
    return f"[{level}] {body}"[:MAX_CDP_LOG_ITEM_LEN]


def format_exception_event(params: Mapping[str, object]) -> str | None:
    details = params.get("exceptionDetails")
    if not isinstance(details, dict):
        return None
    det = cast(dict[str, object], details)
    exc_obj = det.get("exception")
    desc = (
        cast(dict[str, object], exc_obj).get("description") if isinstance(exc_obj, dict) else None
    )
    text = str(desc) if isinstance(desc, str) and desc.strip() else str(det.get("text") or "")
    cleaned = text.strip()
    return f"[exception] {cleaned}"[:MAX_CDP_LOG_ITEM_LEN] if cleaned else None


def format_network_failure(params: Mapping[str, object], urls: Mapping[str, str]) -> str:
    req_id = params.get("requestId")
    url = urls.get(req_id, "") if isinstance(req_id, str) else ""
    res_type = str(params.get("type") or "Other")
    err = str(params.get("errorText") or "net::ERR_FAILED")
    entry = f"[{res_type}] {url}: {err}" if url else f"[{res_type}] {err}"
    return entry[:MAX_CDP_LOG_ITEM_LEN]
