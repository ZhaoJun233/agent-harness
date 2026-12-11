import asyncio
import os
from pathlib import Path

import pytest
from main import is_parent_alive_sync
from tests.lockbay_schedule import config, create, setup_repo, task
from tests.lockbay_servers import workspace_lane

from core.git_ops import run_git
from db.blackboard import BlackboardDB
from models.requests import TaskPatch
from models.schemas import TaskStatus


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_attachment_rollback_and_protected_snapshot(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    note = ".harness/design-notes/dn-0123456789ab.md"
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        missing = await create(c, "asset", design_assets={"note": note})
        assert (await c.post("orchestrator/start", json=config(("slot",)))).status_code == 200
        row = await task(c, missing.task_id, "FAILED")
        assert row.worktree_id is None and row.snapshot_commit is None
        for zone in (".harness", ".lockbay"):
            assert not (repo / zone / "worktrees" / row.task_id).exists()
        (repo / note).parent.mkdir(parents=True, exist_ok=True)
        external = tmp_path / "external-note"
        external.write_text("fixture note")
        await asyncio.to_thread(os.link, external, repo / note)
        linked = await create(c, "asset", design_assets={"note": note})
        rejected = await task(c, linked.task_id, "FAILED")
        assert rejected.worktree_id is None and rejected.snapshot_commit is None
        for zone in (".harness", ".lockbay"):
            assert not (repo / zone / "worktrees" / linked.task_id).exists()
        (repo / note).unlink()
        (repo / note).write_text("fixture note")
        ok = await create(c, "asset", design_assets={"note": note})
        done = await task(c, ok.task_id, "COMPLETED")
        assert done.worktree_path and done.snapshot_commit
        assert (
            await asyncio.to_thread((Path(done.worktree_path) / note).read_text) == "fixture note"
        )
        names = (await run_git(repo, ("ls-tree", "-r", "--name-only", done.snapshot_commit)))[
            1
        ].splitlines()
        assert note not in names and ".env.fixture" not in names
        assert (await c.post("orchestrator/stop")).status_code == 200


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_prompt_rejects_link_before_any_truncation(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        queued = await create(c, "linked")
        target = tmp_path / "external"
        target.write_text("original private fixture")
        directory = repo / ".harness/prompts"
        directory.mkdir(exist_ok=True)
        await asyncio.to_thread(os.link, target, directory / f"{queued.task_id}.md")
        assert (await c.post("orchestrator/start", json=config(("slot",)))).status_code == 200
        async with asyncio.timeout(25):
            while True:
                row = (await c.get("tasks")).json()[0]
                if row["status"] in ("FAILED", "COMPLETED"):
                    break
                await asyncio.sleep(0.03)
        assert target.read_text() == "original private fixture"
        assert row["status"] == "FAILED" and row["snapshot_commit"] is None
        assert (await c.post("orchestrator/stop")).status_code == 200


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_verify_timeout_does_not_autofix_or_orphan(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        job = await create(c, "short", verify_cmd="python -u slow.py")
        cfg = config(("slot",))
        cfg["verify_timeout_sec"] = 2
        assert (await c.post("orchestrator/start", json=cfg)).status_code == 200
        failed = await task(c, job.task_id, "FAILED")
        assert failed.worktree_path and failed.snapshot_commit is None and failed.attempt_count == 1
        pids = await asyncio.to_thread((Path(failed.worktree_path) / "verify-pids").read_text)
        assert len(pids.split()) == 2 and not any(
            is_parent_alive_sync(int(pid)) for pid in pids.split()
        )
        log = (await c.get(f"tasks/{job.task_id}/log")).json()["log"]
        assert "VERIFY-STARTED" in log and "timeout" in log.lower() and "Round 2" not in log
        assert (await c.post("orchestrator/stop")).status_code == 200


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_incompatible_dependencies_defer_without_starving_fifo(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await setup_repo(repo, monkeypatch)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        left = await create(c, "left")
        right = await create(c, "right")
        assert (await c.post("orchestrator/start", json=config(("slot",)))).status_code == 200
        await task(c, right.task_id, "COMPLETED")
        blocked = await create(c, "not-yet", depends_on=[left.task_id, right.task_id])
        ready = await create(c, "ready")
        await task(c, ready.task_id, "COMPLETED")
        deferred = await task(c, blocked.task_id, "PENDING")
        assert (
            deferred.attempt_count == 0
            and deferred.assigned_agent_id is None
            and deferred.worktree_id is None
        )
        # A missing legacy snapshot is an invalid parent, not an endlessly deferred one.
        async with BlackboardDB(repo / ".harness/blackboard.db") as db:
            await db.update_task(
                left.task_id, TaskPatch(status=TaskStatus.COMPLETED, snapshot_commit=None)
            )
        failed = await task(c, blocked.task_id, "FAILED")
        assert failed.worktree_id is None and "snapshot" in (failed.summary_result or "")
        await c.post("orchestrator/stop")
