import asyncio
from pathlib import Path

import pytest
from main import is_parent_alive_sync
from tests.lockbay_schedule import children, config, create, not_alive, setup_repo, task
from tests.lockbay_servers import workspace_lane
from tests.lockbay_terminal import terminal, until
from websockets.exceptions import ConnectionClosedOK


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_two_live_claims_cancel_only_one_slot(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        jobs = [await create(c, "wait"), await create(c, "wait")]
        assert (await c.post("orchestrator/start", json=config())).status_code == 200
        (a, pids_a), (b, pids_b) = await asyncio.gather(children(c, "a"), children(c, "b"))
        assert {a.name, b.name} == {t.task_id for t in jobs} and set(pids_a).isdisjoint(pids_b)
        # Duplicate cancellation must leave the other worker and its checkout alone.
        kill, duplicate = await asyncio.gather(c.post("agents/a/kill"), c.post("agents/a/kill"))
        assert (
            kill.is_success
            and duplicate.is_success
            and (kill.json()["killed"] or duplicate.json()["killed"])
        )
        await not_alive(pids_a)
        assert all(is_parent_alive_sync(pid) for pid in pids_b)
        failed = await task(c, a.name, "FAILED")
        assert failed.assigned_agent_id == "a" and failed.attempt_count == 1
        assert (await c.delete(f"tasks/{b.name}")).status_code == 409
        assert (await c.delete(f"worktrees/{b.name}")).status_code == 409
        assert (await c.post("orchestrator/stop")).json()["active_agent_ids"] == []
        await not_alive(pids_b)
        assert (await task(c, b.name, "FAILED")).assigned_agent_id == "b"


async def test_crash_releases_task_tree_and_recovery_can_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane("rust", repo, tmp_path / "first") as (c, _):
        job = await create(c, "wait")
        assert (await c.post("orchestrator/start", json=config(("slot",)))).status_code == 200
        tree, pids = await children(c, "slot")
    # rust_server terminates the actual daemon without calling orchestrator/stop.
    await not_alive(pids)
    async with workspace_lane("rust", repo, tmp_path / "second") as (c, _):
        restored = await task(c, job.task_id, "FAILED")
        assert restored.assigned_agent_id is None and restored.worktree_path == str(tree)
        assert restored.summary_result == "Interrupted by unexpected shutdown"
        retry = await c.post(f"tasks/{job.task_id}/retry", json={"prompt": "recovered"})
        assert retry.is_success, retry.text
        assert retry.json()["worktree_id"] is None and not await asyncio.to_thread(tree.exists)
        await c.post("orchestrator/start", json=config(("slot",)))
        assert (await task(c, job.task_id, "COMPLETED")).attempt_count == 2
        await c.post("orchestrator/stop")


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_workspace_close_terminates_slow_terminal_after_task_stop(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        job = await create(c, "tail")
        assert (await c.post("orchestrator/start", json=config(("a",)))).is_success
        tree, pids = await children(c, "a")
        async with terminal(c, "a") as slow, terminal(c, "a") as witness:
            await asyncio.to_thread((tree / "send-tail").touch)
            await until(witness, "buffered-tail")
            assert (await c.post("orchestrator/stop")).is_success
            assert (await task(c, job.task_id, "FAILED")).snapshot_commit is None
            assert (await c.delete(str(c.base_url).rstrip("/"))).is_success
            tail: list[str] = []
            async with asyncio.timeout(5):
                with pytest.raises(ConnectionClosedOK) as closed:
                    while len(tail) < 256:
                        part = await slow.recv()
                        assert isinstance(part, str)
                        tail.append(part)
            assert closed.value.rcvd and closed.value.rcvd.code == 1000
            assert "buffered-tail" in "".join(tail)
        await not_alive(pids)


async def test_kill_and_stop_schedule_preserve_semantics_with_concurrent_health(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane("rust", repo, tmp_path / "rust") as (c, _):
        root = f"{c.base_url.scheme}://{c.base_url.netloc.decode()}"
        # 未知工作区仍应保持 404 语义不变。
        missing_kill = await c.post(f"{root}/api/workspaces/missing-ws/agents/a/kill")
        assert missing_kill.status_code == 404 and missing_kill.json()["code"] == "NOT_FOUND"
        missing_stop = await c.post(f"{root}/api/workspaces/missing-ws/orchestrator/stop")
        assert missing_stop.status_code == 404 and missing_stop.json()["code"] == "NOT_FOUND"
        await create(c, "wait")
        assert (await c.post("orchestrator/start", json=config(("a",)))).status_code == 200
        _, pids = await children(c, "a")
        # 并发触发 kill/stop 与 /api/health，验证释放全局 registry 锁后响应正常。
        kill_res, health_1 = await asyncio.gather(
            c.post("agents/a/kill"), c.get(f"{root}/api/health")
        )
        assert kill_res.status_code == 200 and kill_res.json() == {"agent_id": "a", "killed": True}
        assert health_1.status_code == 200 and health_1.json()["status"] == "ok"
        stop_res, health_2 = await asyncio.gather(
            c.post("orchestrator/stop"), c.get(f"{root}/api/health")
        )
        assert stop_res.status_code == 200 and stop_res.json()["orchestrator_running"] is False
        assert health_2.status_code == 200 and health_2.json()["status"] == "ok"
        await not_alive(pids)
