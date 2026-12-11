import asyncio
import json
from pathlib import Path

import httpx
import pytest
from tests.lockbay_servers import workspace_lane
from tests.lockbay_terminal import frame, install_probe, pending, slot, terminal, until
from tests.worktree_fixtures import init_repo
from websockets.exceptions import ConnectionClosed

from core.open_workspaces_store import compute_workspace_id
from models.schemas import AgentSlotState


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_pty_resize_replay_and_exit(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    install_probe(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / "state") as (c, _):
        async with terminal(c) as before:
            await before.send(json.dumps({"type": "resize", "cols": 95, "rows": 32}))
            await before.send(b"binary")
            with pytest.raises(ConnectionClosed):
                await asyncio.wait_for(before.recv(), 5)
            assert before.close_code == 1003
        body = {"preset_id": "custom", "custom_cmd": "python -u fixture.py", "use_worktree": False}
        resp = await c.post("agents/agent-1/start", json=body)
        assert resp.status_code == 200, resp.text
        initial = AgentSlotState.model_validate(resp.json())
        assert initial.pid is None and initial.status == "RUNNING" and initial.preset_id == "custom"
        await slot(c, "RUNNING")
        async with terminal(c) as ws:
            history = await until(ws, "UNICODE:\u6ce2\u5f62")
            assert "READY:True:True:95x32" in history and "AGENT:agent-1" in history
            assert (await c.post("agents/agent-1/start", json=body)).status_code == 409
            assert (await c.delete(str(c.base_url).rstrip("/"))).status_code == 409
            await ws.send(json.dumps({"type": "resize", "cols": 83, "rows": 27}))
            # Resize and stdin share the WS, but propagation to the kernel is asynchronous.
            async with asyncio.timeout(10):
                while True:
                    await frame(ws, "size\r")
                    if "DIM:83x27" in await until(ws, "DIM:"):
                        break
                    await asyncio.sleep(0.03)
            for invalid in ("not-json", '{"type":"resize","cols":0,"rows":2}', '{"type":"input"}'):
                await ws.send(invalid)
            await frame(ws, "hello\r")
            await until(ws, "GOT:hello")
        async with terminal(c) as replay:
            history = await until(replay, "GOT:hello")
            assert "READY:True:True:95x32" in history and "DIM:83x27" in history
            await frame(replay, "end\r")
            assert (await slot(c, "IDLE")).pid is None
        assert (await c.post("agents/agent-1/kill")).json() == {
            "agent_id": "agent-1",
            "killed": False,
        }


async def test_guarded_shell_echoes_partial_edit_without_submitting(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    async with workspace_lane("rust", repo, tmp_path / "state") as (c, _), terminal(c) as ws:
        assert (
            await c.post("agents/agent-1/start", json={"use_worktree": False})
        ).status_code == 200
        await slot(c, "RUNNING")
        await frame(ws, "echo preview-unique")
        await until(ws, "echo preview-unique")
        assert (await c.get("approvals")).json() == []
        await frame(ws, "\x15cd .\r")
        p = await pending(c)
        assert p.command == "cd ." and p.action_type == "shell_context"
        assert (
            await c.post(f"approvals/{p.request_id}", json={"approved": True})
        ).status_code == 200
        await frame(ws, "echo context-check\r")
        p = await pending(c)
        assert p.command == "echo context-check" and p.action_type == "shell_context"
        assert (await c.post("agents/agent-1/kill")).json()["killed"]


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_terminal_input_does_not_follow_focus(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    first, second = tmp_path / "first", tmp_path / "second"
    await init_repo(first)
    await init_repo(second)
    install_probe(first, monkeypatch)
    install_probe(second, monkeypatch)
    async with workspace_lane(lane, first, tmp_path / lane) as (a, _):
        root = f"http://{a.base_url.netloc.decode()}/api/workspaces"
        assert (await a.post(root, json={"repo_root": str(second)})).status_code == 200
        async with (
            httpx.AsyncClient(
                base_url=root + f"/{compute_workspace_id(second)}/",
                headers=a.headers,
                trust_env=False,
            ) as b,
            terminal(a) as wa,
            terminal(b) as wb,
        ):
            req = {
                "preset_id": "custom",
                "custom_cmd": "python -u fixture.py",
                "use_worktree": False,
            }
            for c, w in ((a, wa), (b, wb)):
                assert (await c.post("agents/agent-1/start", json=req)).status_code == 200
                await until(w, "AGENT:agent-1")
            await frame(wa, "first-marker\r")
            await until(wa, "GOT:first-marker")
            await frame(wb, "second-marker\r")
            await until(wb, "GOT:second-marker")
            async with terminal(a) as ra, terminal(b) as rb:
                assert "second-marker" not in await until(ra, "GOT:first-marker")
                assert "first-marker" not in await until(rb, "GOT:second-marker")
            for c in (a, b):
                assert (await c.post("agents/agent-1/kill")).json()["killed"] is True
