"""WebSocket 全局事件广播通道（/ws/events）与真实终端双向流通道（/ws/terminal/{agent_id}）。"""

from __future__ import annotations

import asyncio
import re
from contextlib import suppress

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status
from pydantic import TypeAdapter, ValidationError

from api.deps import get_events, get_terminal_hub
from api.security import verify_ws_origin
from models.schemas import SAFE_ID_PATTERN
from models.ws import TerminalClientFrame, TerminalInputFrame

SAFE_AGENT_ID_RE = re.compile(SAFE_ID_PATTERN)
CLIENT_FRAME_ADAPTER: TypeAdapter[TerminalClientFrame] = TypeAdapter(TerminalClientFrame)
WS_QUEUE_MAX = 256

router = APIRouter()


async def _pump_outbound(websocket: WebSocket, queue: asyncio.Queue[str]) -> None:
    while True:
        payload = await queue.get()
        await websocket.send_text(payload)


def _enqueue_drop_oldest(queue: asyncio.Queue[str], payload: str) -> None:
    if queue.full():
        with suppress(asyncio.QueueEmpty):
            queue.get_nowait()
    queue.put_nowait(payload)


@router.websocket("/ws/events")
async def ws_events(websocket: WebSocket) -> None:
    if not await verify_ws_origin(websocket):
        return
    await websocket.accept()
    events = get_events(websocket.app.state.runtime)
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=WS_QUEUE_MAX)

    async def _listener(payload: str) -> None:
        _enqueue_drop_oldest(queue, payload)

    unsubscribe = events.subscribe(_listener)
    sender_task = asyncio.create_task(_pump_outbound(websocket, queue))
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        unsubscribe()
        sender_task.cancel()
        with suppress(asyncio.CancelledError):
            await sender_task


async def _dispatch_terminal_frame(hub: object, agent_id: str, raw_msg: str) -> None:
    from core.terminal_hub import TerminalHub

    assert isinstance(hub, TerminalHub)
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
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=WS_QUEUE_MAX)

    async def _listener(chunk: str) -> None:
        _enqueue_drop_oldest(queue, chunk)

    snapshot, unsubscribe = hub.subscribe(agent_id, _listener)
    if snapshot:
        await websocket.send_text(snapshot)
    sender_task = asyncio.create_task(_pump_outbound(websocket, queue))
    try:
        while True:
            raw_msg = await websocket.receive_text()
            await _dispatch_terminal_frame(hub, agent_id, raw_msg)
    except WebSocketDisconnect:
        pass
    finally:
        unsubscribe()
        sender_task.cancel()
        with suppress(asyncio.CancelledError):
            await sender_task
