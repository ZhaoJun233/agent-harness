import asyncio
import json
from pathlib import Path

import httpx
import pytest
from tests.lockbay_schedule import children, config, create, not_alive, setup_repo, task
from tests.lockbay_servers import workspace_lane
from tests.lockbay_terminal import pending, slot, terminal, until
from tests.worktree_fixtures import init_repo

from models.requests import PolicyCheckResponse
from models.schemas import ApprovalRequest
from models.ws import ApprovalRequiredEvent, ApprovalResolvedEvent, TaskUpdatedEvent


async def questions(c: httpx.AsyncClient, count: int) -> list[ApprovalRequest]:
    async with asyncio.timeout(10):
        while True:
            items = [ApprovalRequest.model_validate(x) for x in (await c.get("approvals")).json()]
            if len(items) == count:
                return items
            await asyncio.sleep(0.025)


async def hook(c: httpx.AsyncClient, cwd: Path, cmd: str) -> PolicyCheckResponse:
    url = f"http://{c.base_url.netloc.decode()}/api/policy/check"
    data = {"agent_id": "slot", "task_id": "untrusted-id", "command": cmd, "cwd": str(cwd)}
    reply = await c.post(url, json=data, headers={"X-Harness-Client": "cli-hook"}, timeout=15)
    assert reply.status_code == 200, reply.text
    return PolicyCheckResponse.model_validate(reply.json())


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_parallel_hook_decisions_preserve_verify_state_and_event_scope(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, ws):
        job = await create(c, "probe", verify_cmd="python -u slow.py")
        cfg = config(("slot",))
        cfg["verify_timeout_sec"] = 30
        assert (await c.post("orchestrator/start", json=cfg)).is_success
        active = await slot(c, "VERIFYING", "slot")
        assert active.worktree_path
        cwd = Path(active.worktree_path)
        async with terminal(c, "slot") as tty:
            await until(tty, "VERIFY-STARTED")
        cmds = ("git -c color.ui=false status", "ssh -V")
        hooks = [asyncio.create_task(hook(c, cwd, cmd)) for cmd in cmds]
        reqs = await questions(c, 2)
        assert {p.task_id for p in reqs} == {job.task_id}
        await task(c, job.task_id, "VERIFYING")
        replies = await asyncio.gather(
            *(
                c.post(f"approvals/{p.request_id}", json={"approved": p.command == cmds[0]})
                for p in reqs
            )
        )
        assert all(r.is_success for r in replies)
        assert [r.allowed for r in await asyncio.gather(*hooks)] == [True, False]
        await task(c, job.task_id, "VERIFYING")
        assert (await c.post("agents/slot/kill")).json()["killed"]
        await task(c, job.task_id, "FAILED")
        seen: dict[str, list[bool | None]] = {p.request_id: [] for p in reqs}
        states: list[str] = []
        async with asyncio.timeout(10):
            while not states or states[-1] != "FAILED":
                event = json.loads(await ws.recv())
                assert event["workspace_id"] == c.base_url.path.rstrip("/").split("/")[-1]
                if event["type"] == "task_updated":
                    t = TaskUpdatedEvent.model_validate(event).payload
                    assert t.task_id == job.task_id
                    states.append(t.status.value)
                elif event["type"] in ("approval_required", "approval_resolved"):
                    dto = (
                        ApprovalRequiredEvent
                        if event["type"] == "approval_required"
                        else ApprovalResolvedEvent
                    )
                    p = dto.model_validate(event).payload
                    assert p.task_id == job.task_id and p.agent_id == "slot"
                    seen[p.request_id].append(p.approved)
        assert states == ["PENDING", "RUNNING", "VERIFYING", "FAILED"]
        assert all(seen[p.request_id] == [None, p.command == cmds[0]] for p in reqs)
        await c.post("orchestrator/stop")


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_overlapping_hook_scope_and_cancel_drain(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        first = await create(c, "wait")
        assert (await c.post("orchestrator/start", json=config(("slot",)))).status_code == 200
        path, ids = await children(c, "slot")
        gitcmd = "git -c color.ui=false status"
        remote = "ssh -V"
        g = asyncio.create_task(hook(c, path, gitcmd))
        h = asyncio.create_task(hook(c, path, remote))
        reqs = await questions(c, 2)
        assert {p.task_id for p in reqs} == {first.task_id}
        await task(c, first.task_id, "WAITING_APPROVAL")
        q = next(p for p in reqs if p.command == gitcmd)
        res = await c.post(
            f"approvals/{q.request_id}", json={"approved": True, "allow_task_similar": True}
        )
        assert res.json()["allow_task_similar"] is True and (await g).allowed
        assert (await task(c, first.task_id, "WAITING_APPROVAL")).worktree_id == first.task_id
        q = next(p for p in reqs if p.command == remote)
        assert (
            await c.post(f"approvals/{q.request_id}", json={"approved": False})
        ).status_code == 200
        assert not (await h).allowed
        await task(c, first.task_id, "RUNNING")
        cached = await hook(c, path, gitcmd)
        assert cached.allowed and cached.risk_level == "SAFE"
        assert not (await hook(c, path, "shutdown --help")).allowed
        queued = asyncio.create_task(hook(c, path, remote))
        p = await pending(c)
        assert (await c.post("agents/slot/kill")).json()["killed"] is True
        assert not (await queued).allowed
        assert (
            await c.post(f"approvals/{p.request_id}", json={"approved": True})
        ).status_code == 404
        await not_alive(ids)
        failed = await task(c, first.task_id, "FAILED")
        assert failed.snapshot_commit is None and failed.worktree_path == str(path)
        second = await create(c, "wait")
        path2, ids2 = await children(c, "slot")
        q2 = asyncio.create_task(hook(c, path2, gitcmd))
        r2 = await pending(c)
        assert r2.task_id == second.task_id and r2.request_id != p.request_id
        assert (await c.post("orchestrator/stop")).status_code == 200
        assert not (await q2).allowed
        await not_alive(ids2)
        await task(c, second.task_id, "FAILED")
        assert (await c.get("approvals")).json() == []


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_custom_and_verify_gate_denial_and_attempt_cache(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    cfg = config(("guard",))
    cfg["custom_cmd"] = "git -c color.ui=false status --short"
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        first = await create(c, "one", verify_cmd="git -c color.ui=true status --short")
        assert (await c.post("orchestrator/start", json=cfg)).status_code == 200
        p = await pending(c)
        assert p.task_id == first.task_id
        await task(c, first.task_id, "WAITING_APPROVAL")
        await c.post(
            f"approvals/{p.request_id}", json={"approved": True, "allow_task_similar": True}
        )
        await task(c, first.task_id, "COMPLETED")
        second = await create(c, "two", verify_cmd="git -c color.ui=true status --short")
        p = await pending(c)
        assert p.task_id == second.task_id and p.command == cfg["custom_cmd"]
        await c.post(f"approvals/{p.request_id}", json={"approved": True})
        verify = await pending(c)
        assert verify.request_id != p.request_id and verify.command == second.verify_cmd
        await c.post(
            f"approvals/{verify.request_id}", json={"approved": False, "allow_task_similar": True}
        )
        result = await task(c, second.task_id, "FAILED")
        assert result.snapshot_commit is None and result.attempt_count == 1
        log = (await c.get(f"tasks/{second.task_id}/log")).json()["log"]
        assert "Round 2" not in log and "[Policy DENIED]" in log
        assert (await c.post("orchestrator/stop")).status_code == 200


async def test_exited_process_retires_hook_before_verify_approval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane("rust", repo, tmp_path / "rust") as (c, _):
        job = await create(c, "release", verify_cmd="git -c color.ui=false status --short")
        assert (await c.post("orchestrator/start", json=config(("slot",)))).is_success
        active = await slot(c, "RUNNING", "slot")
        assert active.worktree_path
        async with terminal(c, "slot") as tty:
            await until(tty, "READY-TO-EXIT")
            caller = asyncio.create_task(hook(c, Path(active.worktree_path), "ssh -V"))
            old = await pending(c)
            await task(c, job.task_id, "WAITING_APPROVAL")
            # The fixture exits independently of the blocked hook client.
            await asyncio.to_thread((Path(active.worktree_path) / "release-now").touch)
            assert not (await caller).allowed
        verify = await pending(c)
        assert verify.request_id != old.request_id and verify.command == job.verify_cmd
        row = next(r for r in (await c.get("tasks")).json() if r["task_id"] == job.task_id)
        assert row["status"] == "WAITING_APPROVAL"
        assert (
            await c.post(f"approvals/{old.request_id}", json={"approved": True})
        ).status_code == 404
        await c.post(f"approvals/{verify.request_id}", json={"approved": True})
        await task(c, job.task_id, "COMPLETED")
        await c.post("orchestrator/stop")
