"""Exercise both real listeners; claim is internal and cancellation uses the agent route."""

import asyncio
from pathlib import Path

import pytest
from tests.lockbay_schedule import config, create, setup_repo, task, transitions
from tests.lockbay_servers import workspace_lane
from tests.worktree_fixtures import init_repo

from core.git_ops import run_git
from models.requests import OrchestratorStateResponse


async def test_scheduler_validation_matches_python_wire_contract(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    records: list[list[object]] = []
    for lane in ("python", "rust"):
        async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
            invalid: tuple[object, ...] = (
                [],
                {"agent_ids": []},
                {"agent_ids": ["a", "b", "c", "d", "e"]},
                {"agent_ids": [3, "bad.slot"]},
                {"agent_ids": "a"},
                {"preset_id": "other", "custom_cmd": 1},
                {"auto_fix": "sometimes"},
                {"auto_fix": None},
                {"task_timeout_sec": 0, "verify_timeout_sec": 86401},
                {"task_timeout_sec": "NaN", "verify_timeout_sec": "invalid"},
            )
            out: list[object] = []
            for body in invalid:
                reply = await c.post("orchestrator/start", json=body)
                assert reply.status_code == 400, reply.text
                out.append(reply.json())
            body = {"agent_ids": ["only"], "auto_fix": "off", "task_timeout_sec": "1.25"}
            result = await c.post("orchestrator/start", json=body)
            assert result.status_code == 200, result.text
            state = OrchestratorStateResponse.model_validate(result.json())
            assert not state.auto_fix_enabled and state.active_agent_ids == ("only",)
            out.append(state.model_dump())
            await c.post("orchestrator/stop")
            records.append(out)
    assert records[0] == records[1]


async def test_scheduler_routes_and_idle_exclusion(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    records: list[list[object]] = []
    for lane in ("python", "rust"):
        async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
            out: list[object] = []
            for req in ({"preset_id": "shell"}, {"agent_ids": ["a", "a"]}, {"preset_id": "custom"}):
                r = await c.post("orchestrator/start", json=req)
                assert r.status_code == 400, r.text
                out.append(r.json())
            responses = await asyncio.gather(
                c.post("orchestrator/start"), c.post("orchestrator/start")
            )
            assert sorted(r.status_code for r in responses) == [200, 409]
            active = OrchestratorStateResponse.model_validate(
                next(r.json() for r in responses if r.is_success)
            )
            assert active.orchestrator_running and active.active_agent_ids == ("agent-1", "agent-2")
            assert (await c.delete(str(c.base_url).rstrip("/"))).status_code == 409
            assert (
                await c.post("agents/agent-3/start", json={"use_worktree": False})
            ).status_code == 409
            assert (await c.post("agents/agent-1/kill")).json()["killed"] is False
            out.append(active.model_dump())
            stop = await c.post("orchestrator/stop")
            assert stop.status_code == 200 and stop.json()["active_agent_ids"] == []
            out.append(stop.json())
            for op in ("claim", "cancel"):
                assert (await c.post(f"tasks/example/{op}")).status_code == 404
            records.append(out)
    assert records[0] == records[1]


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_workers_claim_run_verify_and_relay_dependency(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, ws):
        parent = await create(c, "parent", verify_cmd="python -u verify.py")
        child = await create(c, "child", depends_on=[parent.task_id])
        other = await create(c, "independent")
        r = await c.post("orchestrator/start", json=config())
        assert r.status_code == 200, r.text
        updates = await transitions(ws, {t.task_id for t in (parent, child, other)})
        assert updates[parent.task_id] == [
            "PENDING",
            "RUNNING",
            "VERIFYING",
            "RUNNING",
            "VERIFYING",
            "COMPLETED",
        ]
        assert (
            updates[child.task_id] == updates[other.task_id] == ["PENDING", "RUNNING", "COMPLETED"]
        )
        p = await task(c, parent.task_id, "COMPLETED")
        ch = await task(c, child.task_id, "COMPLETED")
        assert p.attempt_count == ch.attempt_count == 1 and ch.base_commit == p.snapshot_commit
        assert p.snapshot_commit and ch.snapshot_commit and ch.worktree_path
        assert "VERIFY-OK" in (p.summary_result or "") and "RAN:child:1" in (
            ch.summary_result or ""
        )
        files = (await run_git(repo, ("ls-tree", "-r", "--name-only", ch.snapshot_commit)))[
            1
        ].splitlines()
        assert "child.rounds" in files and "parent.rounds" in files and ".env.fixture" not in files
        assert not (repo / "parent.rounds").exists()
        log = (await c.get(f"tasks/{p.task_id}/log")).json()["log"]
        for word in (
            "=== Round 1 (Initial) ===",
            "=== Round 2 (Auto-Fix) ===",
            "RAN:parent:1",
            "RAN:parent:2",
            "VERIFY-RETRY",
            "VERIFY-OK",
        ):
            assert word in log, log
        assert (await c.post("orchestrator/stop")).status_code == 200
