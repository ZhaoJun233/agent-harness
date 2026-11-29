"""CDP 轻量 WebSocket RPC 会话、Fetch SSRF 拦截与日志/截图采集。"""

from __future__ import annotations

import asyncio
import base64
import json
from collections.abc import Mapping
from typing import Protocol, cast

from core.cdp_helpers import (
    MAX_CDP_LOG_ITEM_LEN,
    MAX_SCREENSHOT_B64_LEN,
    build_screenshot_clip,
    format_console_event,
    format_exception_event,
    format_network_failure,
    is_allowed_cdp_fetch_url,
)
from core.cdp_helpers import (
    discover_page_ws_url as discover_page_ws_url,
)
from core.cdp_helpers import (
    write_capture_png_sync as write_capture_png_sync,
)
from models.preview import DesignBoundingRect

MAX_CDP_LOG_ITEMS = 20
MAX_TRACKED_REQUESTS = 500


class _CdpTransport(Protocol):
    async def send(self, message: str) -> None: ...
    async def recv(self) -> str | bytes: ...


class CdpSession:
    def __init__(self, ws: _CdpTransport, blocked_ports: frozenset[int] = frozenset()) -> None:
        self._ws, self._blocked_ports = ws, blocked_ports
        self._next_id, self._loaded = 0, False
        self.console_errors: list[str] = []
        self.network_errors: list[str] = []
        self._request_urls: dict[str, str] = {}

    async def _send_nowait(self, method: str, params: Mapping[str, object]) -> None:
        self._next_id += 1
        payload = {"id": self._next_id, "method": method, "params": params}
        await self._ws.send(json.dumps(payload))

    def _record_request(self, params: Mapping[str, object]) -> None:
        req_id, req_obj = params.get("requestId"), params.get("request")
        if (
            isinstance(req_id, str)
            and isinstance(req_obj, dict)
            and len(self._request_urls) < MAX_TRACKED_REQUESTS
        ):
            url = cast(dict[str, object], req_obj).get("url")
            if isinstance(url, str):
                self._request_urls[req_id] = url[:MAX_CDP_LOG_ITEM_LEN]

    async def _handle_fetch_paused(self, params: Mapping[str, object]) -> None:
        req_id, req_obj = params.get("requestId"), params.get("request")
        if not isinstance(req_id, str):
            return
        raw_url = cast(dict[str, object], req_obj).get("url") if isinstance(req_obj, dict) else ""
        url = raw_url if isinstance(raw_url, str) else ""
        if is_allowed_cdp_fetch_url(url, self._blocked_ports):
            await self._send_nowait("Fetch.continueRequest", {"requestId": req_id})
            return
        await self._send_nowait(
            "Fetch.failRequest", {"requestId": req_id, "errorReason": "BlockedByClient"}
        )

    def _append_console(self, entry: str | None) -> None:
        if entry and len(self.console_errors) < MAX_CDP_LOG_ITEMS:
            self.console_errors.append(entry)

    async def _dispatch_event(self, method: str, params: Mapping[str, object]) -> None:
        if method == "Fetch.requestPaused":
            await self._handle_fetch_paused(params)
        elif method == "Page.loadEventFired":
            self._loaded = True
        elif method == "Runtime.consoleAPICalled":
            self._append_console(format_console_event(params))
        elif method == "Runtime.exceptionThrown":
            self._append_console(format_exception_event(params))
        elif method == "Network.requestWillBeSent":
            self._record_request(params)
        elif method == "Network.loadingFailed" and len(self.network_errors) < MAX_CDP_LOG_ITEMS:
            self.network_errors.append(format_network_failure(params, self._request_urls))

    def _parse_frame(self, raw: str | bytes) -> dict[str, object] | None:
        text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else raw
        parsed: object = json.loads(text)
        return cast(dict[str, object], parsed) if isinstance(parsed, dict) else None

    async def call(
        self, method: str, params: Mapping[str, object] | None = None
    ) -> dict[str, object]:
        self._next_id += 1
        cmd_id = self._next_id
        await self._ws.send(json.dumps({"id": cmd_id, "method": method, "params": params or {}}))
        while True:
            msg = self._parse_frame(await self._ws.recv())
            if msg is None:
                continue
            if msg.get("id") == cmd_id:
                if "error" in msg:
                    raise RuntimeError(f"CDP {method} error: {msg['error']}")
                res = msg.get("result")
                return cast(dict[str, object], res) if isinstance(res, dict) else {}
            ev_method, ev_params = msg.get("method"), msg.get("params")
            if isinstance(ev_method, str) and isinstance(ev_params, dict):
                await self._dispatch_event(ev_method, cast(dict[str, object], ev_params))

    async def pump_events(self, wait_sec: float, stop_on_load: bool) -> None:
        deadline = asyncio.get_running_loop().time() + wait_sec
        while (not stop_on_load or not self._loaded) and (
            remaining := deadline - asyncio.get_running_loop().time()
        ) > 0:
            try:
                raw = await asyncio.wait_for(self._ws.recv(), timeout=remaining)
            except TimeoutError:
                return
            msg = self._parse_frame(raw)
            if msg is not None and isinstance(msg.get("method"), str):
                ev_params = msg.get("params")
                if isinstance(ev_params, dict):
                    await self._dispatch_event(
                        str(msg["method"]), cast(dict[str, object], ev_params)
                    )

    async def capture_png(self, rect: DesignBoundingRect) -> bytes:
        params: dict[str, object] = {"format": "png"}
        if clip := build_screenshot_clip(rect):
            params["clip"] = clip
        data = (await self.call("Page.captureScreenshot", params)).get("data")
        if not isinstance(data, str) or not data:
            raise RuntimeError("CDP captureScreenshot returned empty payload")
        if len(data) > MAX_SCREENSHOT_B64_LEN:
            raise ValueError("Oversized base64 PNG payload from CDP")
        return base64.b64decode(data, validate=True)
