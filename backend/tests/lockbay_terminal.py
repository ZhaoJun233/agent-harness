"""Real terminal clients and a harmless, interactive child for both backend lanes."""

import asyncio
import json
import os
import sys
from pathlib import Path

import httpx
import pytest
from websockets.asyncio.client import ClientConnection, connect
from websockets.typing import Origin

from core.compressor import CSI_RE, OSC_RE
from models.requests import AgentsSnapshotResponse
from models.schemas import AgentSlotState, ApprovalRequest

PROBE = """\
import os, sys
def size():
    s = os.get_terminal_size()
    return f'{s.columns}x{s.lines}'
print(f'READY:{sys.stdin.isatty()}:{sys.stdout.isatty()}:{size()}', flush=True)
print('AGENT:' + os.environ['HARNESS_AGENT_ID'], flush=True)
print('UNICODE:\\u6ce2\\u5f62', flush=True)
for text in sys.stdin:
    line = text.strip()
    if line == 'end': break
    print('DIM:' + size() if line == 'size' else 'GOT:' + line, flush=True)
"""


def install_probe(repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "PATH", os.pathsep.join((str(Path(sys.executable).parent), os.environ["PATH"]))
    )
    (repo / "fixture.py").write_text(PROBE, encoding="ascii")


def terminal(c: httpx.AsyncClient, agent: str = "agent-1") -> connect:
    ws_id = c.base_url.path.rstrip("/").split("/")[-1]
    url = f"ws://{c.base_url.netloc.decode()}/ws/terminal/{ws_id}/{agent}"
    return connect(url, origin=Origin("http://localhost:5173"), proxy=None)


async def until(ws: ClientConnection, marker: str) -> str:
    data = ""
    try:
        async with asyncio.timeout(15):
            while marker not in CSI_RE.sub("", OSC_RE.sub("", data)):
                part = await ws.recv()
                assert isinstance(part, str)
                data += part
    except TimeoutError as exc:
        raise AssertionError(f"Missing {marker!r}; terminal tail: {data[-512:]!r}") from exc
    return CSI_RE.sub("", OSC_RE.sub("", data))


async def slot(c: httpx.AsyncClient, status: str, aid: str = "agent-1") -> AgentSlotState:
    async with asyncio.timeout(15):
        while True:
            slots = AgentsSnapshotResponse.model_validate((await c.get("agents")).json())
            current = next(s for s in slots.agents if s.agent_id == aid)
            assert current.status != "FAILED" or status == "FAILED", current.last_error
            if current.status == status and (status != "RUNNING" or current.pid):
                return current
            await asyncio.sleep(0.025)


async def frame(ws: ClientConnection, data: str) -> None:
    await ws.send(json.dumps({"type": "input", "data": data}))


async def pending(c: httpx.AsyncClient) -> ApprovalRequest:
    async with asyncio.timeout(10):
        while True:
            items = (await c.get("approvals")).json()
            if items:
                assert len(items) == 1
                return ApprovalRequest.model_validate(items[0])
            await asyncio.sleep(0.025)


async def drained(c: httpx.AsyncClient) -> None:
    async with asyncio.timeout(5):
        while True:
            if (await c.get("approvals")).json() == []:
                return
            await asyncio.sleep(0.03)
