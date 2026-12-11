import asyncio
import json
import os
import re
from datetime import datetime
from pathlib import Path

import httpx
import pytest
from tests.lockbay_servers import workspace_lane
from tests.lockbay_terminal import drained, frame, install_probe, pending, slot, terminal, until
from tests.worktree_fixtures import init_repo
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import InvalidStatus
from websockets.typing import Origin

from core.git_ops import run_git
from models.schemas import AgentSlotState, ApprovalRequest
from models.ws import ApprovalRequiredEvent, ApprovalResolvedEvent


async def event(ws: ClientConnection, kind: str) -> str:
    async with asyncio.timeout(10):
        while True:
            msg = await ws.recv()
            assert isinstance(msg, str)
            if json.loads(msg)["type"] == kind:
                return msg


async def approval_cycle(
    c: httpx.AsyncClient, ws: ClientConnection, approved: bool
) -> list[object]:
    command = "git -c color.ui=false status --short"
    req = {"preset_id": "custom", "custom_cmd": command, "use_worktree": False}
    first = await c.post("agents/agent-1/start", json=req)
    assert first.status_code == 200 and first.json()["status"] == "WAITING_APPROVAL"
    p = await pending(c)
    asked = ApprovalRequiredEvent.model_validate_json(await event(ws, "approval_required"))
    assert asked.payload == p and asked.workspace_id in c.base_url.path
    assert (
        re.fullmatch("[0-9a-f]{12}", p.request_id) and datetime.fromisoformat(p.created_at).tzinfo
    )
    assert (p.command, p.approved, p.action_type) == (command, None, "git_config_override")
    result = await c.post(
        f"approvals/{p.request_id}", json={"approved": approved, "allow_task_similar": True}
    )
    assert result.status_code == 200
    decision = ApprovalRequest.model_validate(result.json())
    assert decision == p.model_copy(update={"approved": approved})
    resolved = ApprovalResolvedEvent.model_validate_json(await event(ws, "approval_resolved"))
    assert resolved.payload == decision and resolved.workspace_id == asked.workspace_id
    end = await slot(c, "IDLE" if approved else "STOPPED")
    assert (await c.get("approvals")).json() == []
    return [
        first.json(),
        decision.model_dump(exclude={"request_id", "created_at"}),
        end.model_dump(),
    ]


async def test_manual_approval_differential(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    records: list[list[object]] = []
    for lane in ("python", "rust"):
        async with workspace_lane(lane, repo, tmp_path / lane) as (c, ws):
            out: list[object] = []
            for allow in (False, True):
                out.extend(await approval_cycle(c, ws, allow))
            bad = await c.post("approvals/missing", json={"approved": True})
            assert bad.status_code == 404
            out.append(bad.json())
            # No real destructive instruction is sent even should validation regress.
            for body, code in (
                ({"preset_id": "custom"}, 400),
                ({"custom_cmd": "echo"}, 400),
                ({"verify_cmd": "shutdown --help"}, 403),
            ):
                r = await c.post("agents/agent-1/start", json=body)
                assert r.status_code == code
                out.append(r.json())
            records.append(out)
    assert records[0] == records[1]


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_manual_worktree_verify_and_spawn_rollback(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    install_probe(repo, monkeypatch)
    await run_git(repo, ("add", "fixture.py"))
    await run_git(repo, ("commit", "-m", "fixture"))
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _), terminal(c) as term:
        req = {
            "preset_id": "custom",
            "custom_cmd": "python -u fixture.py",
            "verify_cmd": "git --version",
        }
        assert (await c.post("agents/agent-1/start", json=req)).status_code == 200
        live = await slot(c, "RUNNING")
        assert (
            live.worktree_id == "agent-1"
            and live.worktree_path
            and await asyncio.to_thread(Path(live.worktree_path).is_dir)
        )
        assert (await c.post("worktrees/agent-1/merge")).status_code == 409
        assert (await c.delete("worktrees/agent-1")).status_code == 409
        await until(term, "AGENT:agent-1")
        await frame(term, "end\r")
        await until(term, "git version")
        assert (await slot(c, "IDLE")).worktree_id == "agent-1"
        assert (await c.delete("worktrees/agent-1")).status_code == 200
        assert (await slot(c, "IDLE")).worktree_id is None
        req = {"preset_id": "custom", "custom_cmd": "nonexistent-lockbay-fixture-binary"}
        assert (await c.post("agents/agent-1/start", json=req)).status_code == 200
        assert (await slot(c, "FAILED")).last_error
        assert not await asyncio.to_thread(Path(live.worktree_path).exists)


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_shell_freezes_denies_and_rechecks_pasted_lines(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _), terminal(c) as term:
        req = {"use_worktree": False}
        assert (
            AgentSlotState.model_validate(
                (await c.post("agents/agent-1/start", json=req)).json()
            ).status
            == "RUNNING"
        )
        await slot(c, "RUNNING")
        # Ctrl+C during PowerShell startup terminates the host. Wait for executed output,
        # distinguished from the echoed command by the preceding newline.
        marker = "LOCKBAY_SHELL_READY"
        await frame(term, f"echo {marker}\r")
        await until(term, ("\r\n" if os.name == "nt" else "\n") + marker)
        first, second = (
            "git -c color.ui=false status --short",
            "git -c color.ui=true status --short",
        )
        await frame(term, first + "\r" + second + "\r")
        p = await pending(c)
        assert p.command == first
        await frame(term, "echo ignored > frozen.txt\r")
        await frame(term, "\x03")
        await drained(c)
        assert (
            await c.post(f"approvals/{p.request_id}", json={"approved": True})
        ).status_code == 404
        await frame(term, first + "\r" + second + "\r")
        p = await pending(c)
        assert p.command == first
        assert (
            await c.post(f"approvals/{p.request_id}", json={"approved": True})
        ).status_code == 200
        p = await pending(c)
        assert p.command == second
        assert (
            await c.post(f"approvals/{p.request_id}", json={"approved": False})
        ).status_code == 200
        await until(term, "[Policy DENIED]")
        assert not (repo / "frozen.txt").exists()
        assert (await c.post("agents/agent-1/kill")).json()["killed"] is True
        assert (await c.post("agents/agent-1/kill")).json()["killed"] is False


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_terminal_ws_scopes_origin_and_parent(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        ws_id = c.base_url.path.rstrip("/").split("/")[-1]
        root = f"ws://{c.base_url.netloc.decode()}/ws/terminal/"
        for path, origin in (
            (f"{ws_id}/agent-1", "null"),
            (f"{ws_id}/agent-1?parent_pid=1", "http://localhost:5173"),
            ("missing/agent-1", "http://localhost:5173"),
        ):
            with pytest.raises(InvalidStatus) as rejected:
                async with connect(root + path, origin=Origin(origin), proxy=None):
                    pytest.fail("untrusted terminal WebSocket accepted")
            assert rejected.value.response.status_code == 403
        async with terminal(c) as term:
            assert (await c.delete(str(c.base_url).rstrip("/"))).status_code == 200
            await asyncio.wait_for(term.wait_closed(), 5)
            assert term.close_code == 1000
