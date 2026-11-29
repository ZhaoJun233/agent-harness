"""WebSocket 全局事件广播通道（/ws/events）与真实终端双向流通道（/ws/terminal/{agent_id}）。"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from contextlib import suppress

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status
from pydantic import TypeAdapter, ValidationError

from api.deps import get_events, get_terminal_hub
from api.security import verify_ws_origin
from core.terminal_hub import TerminalHub
from models.schemas import SAFE_ID_PATTERN
from models.ws import TerminalClientFrame, TerminalInputFrame

SAFE_AGENT_ID_RE = re.compile(SAFE_ID_PATTERN)
CLIENT_FRAME_ADAPTER: TypeAdapter[TerminalClientFrame] = TypeAdapter(TerminalClientFrame)
EVENT_QUEUE_MAX = 1024
TERM_QUEUE_MAX = 256
WS_SEND_TIMEOUT_SEC = 5.0

router = APIRouter()


async def _pump_outbound(websocket: WebSocket, queue: asyncio.Queue[str]) -> None:
    while True:
        payload = await queue.get()
        async with asyncio.timeout(WS_SEND_TIMEOUT_SEC):
            await websocket.send_text(payload)


def _enqueue_drop_oldest(queue: asyncio.Queue[str], payload: str) -> None:
    if queue.full():
        with suppress(asyncio.QueueEmpty):
            queue.get_nowait()
    queue.put_nowait(payload)


async def _recv_text_loop(
    websocket: WebSocket, on_message: Callable[[str], Awaitable[None]] | None
) -> None:
    while True:
        packet = await websocket.receive()
        if packet.get("type") == "websocket.disconnect":
            return
        text = packet.get("text")
        if text is None:
            await websocket.close(code=status.WS_1003_UNSUPPORTED_DATA, reason="Text frames only")
            return
        if on_message is not None:
            await on_message(text)


async def _run_bidirectional_ws(
    websocket: WebSocket,
    sender_task: asyncio.Task[None],
    on_message: Callable[[str], Awaitable[None]] | None = None,
) -> None:
    recv_task = asyncio.create_task(_recv_text_loop(websocket, on_message))
    try:
        _, pending = await asyncio.wait(
            {recv_task, sender_task}, return_when=asyncio.FIRST_COMPLETED
        )
        for task in pending:
            task.cancel()
        for task in (recv_task, sender_task):
            with suppress(asyncio.CancelledError, WebSocketDisconnect, TimeoutError, RuntimeError):
                await task
    except BaseException:
        for task in (recv_task, sender_task):
            if not task.done():
                task.cancel()
        with suppress(BaseException):
            await asyncio.gather(recv_task, sender_task, return_exceptions=True)
        raise


@router.websocket("/ws/events")
async def ws_events(websocket: WebSocket) -> None:
    if not await verify_ws_origin(websocket):
        return
    await websocket.accept()
    events = get_events(websocket.app.state.runtime)
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=EVENT_QUEUE_MAX)

    async def _listener(payload: str) -> None:
        _enqueue_drop_oldest(queue, payload)

    unsubscribe = events.subscribe(_listener)
    try:
        sender_task = asyncio.create_task(_pump_outbound(websocket, queue))
        await _run_bidirectional_ws(websocket, sender_task)
    finally:
        unsubscribe()


async def _dispatch_terminal_frame(hub: TerminalHub, agent_id: str, raw_msg: str) -> None:
    try:
        frame = CLIENT_FRAME_ADAPTER.validate_json(raw_msg)
    except ValidationError:
        return
    if isinstance(frame, TerminalInputFrame):
        await hub.send_input(agent_id, frame.data)
    else:
        await hub.resize(agent_id, frame.cols, frame.rows)


@router.websocket("/ws/terminal/{agent_id}")
async def ws_terminal(websocket: WebSocket, agent_id: str) -> None:
    if not await verify_ws_origin(websocket):
        return
    if not SAFE_AGENT_ID_RE.fullmatch(agent_id):
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION, reason="Invalid agent_id")
        return
    await websocket.accept()
    hub = get_terminal_hub(websocket.app.state.runtime)
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=TERM_QUEUE_MAX)

    async def _listener(chunk: str) -> None:
        _enqueue_drop_oldest(queue, chunk)

    snapshot, unsubscribe = hub.subscribe(agent_id, _listener)
    try:
        if snapshot:
            async with asyncio.timeout(WS_SEND_TIMEOUT_SEC):
                await websocket.send_text(snapshot)
        sender_task = asyncio.create_task(_pump_outbound(websocket, queue))

        async def _on_frame(raw_msg: str) -> None:
            await _dispatch_terminal_frame(hub, agent_id, raw_msg)

        await _run_bidirectional_ws(websocket, sender_task, _on_frame)
    except (WebSocketDisconnect, TimeoutError, RuntimeError):
        pass
    finally:
        unsubscribe()
