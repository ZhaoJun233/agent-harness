"""Test file/Git effects together with the messages an existing client consumes."""

import asyncio
import json
from pathlib import Path

import httpx
import pytest
from tests.lockbay_servers import daemon_binary, python_server, rust_server
from tests.worktree_fixtures import init_repo
from websockets.asyncio.client import connect
from websockets.typing import Origin

from core.git_ops import run_git
from core.open_workspaces_store import compute_workspace_id
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import TaskStatus
from models.ws import TaskUpdatedEvent, WorkspaceChangedEvent


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_task_guards_reconciliation_and_merge_events(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    info = await WorktreeManager(repo).create_worktree("owned")
    wt, ws_id = Path(info.worktree_path), compute_workspace_id(repo)
    origin_manager = (
        python_server(repo, tmp_path / "state")
        if lane == "python"
        else rust_server(await daemon_binary(), repo, tmp_path / "state")
    )
    async with (
        origin_manager as origin,
        httpx.AsyncClient(
            base_url=origin, headers={"X-Harness-Client": "desktop-ui"}, trust_env=False
        ) as c,
        connect(
            origin.replace("http:", "ws:") + "/ws/events",
            origin=Origin("http://localhost:5173"),
            proxy=None,
        ) as ws,
        BlackboardDB(repo / ".harness/blackboard.db") as board,
    ):
        url = f"/api/workspaces/{ws_id}/worktrees/owned"
        owner = await board.create_task(CreateTaskRequest(title="Owner", prompt="fixture"))
        child = await board.create_task(
            CreateTaskRequest(title="Child", prompt="fixture", depends_on=(owner.task_id,))
        )
        await board.update_task(
            owner.task_id,
            TaskPatch(status=TaskStatus.RUNNING, worktree_id="owned", worktree_path=str(wt)),
        )
        for response in (await c.post(url + "/merge"), await c.delete(url)):
            assert (
                response.status_code == 409
                and response.json()["message"] == "Cannot operate on active worktree: owned"
            )
        await board.update_task(owner.task_id, TaskPatch(status=TaskStatus.FAILED))
        denied = await c.delete(url)
        assert (
            denied.status_code == 409
            and denied.json()["message"] == "Worktree owned has unfinished dependents"
        )
        assert await asyncio.to_thread(wt.is_dir)
        (wt / "feature").write_bytes(b"feature\n")
        merge = await c.post(url + "/merge")
        assert merge.status_code == 200 and merge.json()["merged"], merge.text
        event = WorkspaceChangedEvent.model_validate_json(await asyncio.wait_for(ws.recv(), 5))
        assert event.workspace_id == event.payload.workspace_id == ws_id
        assert event.payload.repo_root == str(repo.resolve()) and event.payload.branch == "main"
        assert event.payload.head_commit == merge.json()["merge_commit"]
        assert event.payload.metadata_version and event.payload.metadata_version.sequence > 1
        assert str(repo.resolve()) in event.payload.recent_workspaces
        await board.update_task(
            owner.task_id,
            TaskPatch(status=TaskStatus.COMPLETED, snapshot_commit=event.payload.head_commit),
        )
        removed = await c.delete(url)
        assert removed.status_code == 200 and removed.json() == {
            "worktree_id": "owned",
            "removed": True,
        }
        raw = await asyncio.wait_for(ws.recv(), 5)
        update = TaskUpdatedEvent.model_validate_json(raw)
        assert update.workspace_id == ws_id
        assert update.payload.worktree_id is None and update.payload.worktree_path is None
        stored = {t.task_id: t for t in await board.list_tasks()}
        assert json.loads(raw)["payload"] == stored[owner.task_id].model_dump(mode="json")
        assert stored[child.task_id] == child and not await asyncio.to_thread(wt.exists)


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_reverted_private_commit_still_blocks_merge(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    wt = Path((await WorktreeManager(repo).create_worktree("history")).worktree_path)
    (wt / "nested").mkdir()
    (wt / "nested/.ENV.local").write_bytes(b"fixture-only\n")
    await run_git(wt, ("add", "-f", "nested/.ENV.local"))
    await run_git(wt, ("commit", "-m", "fixture"))
    await run_git(wt, ("revert", "--no-edit", "HEAD"))
    before = (await run_git(repo, ("rev-parse", "HEAD")))[1]
    server = (
        python_server(repo, tmp_path / "state")
        if lane == "python"
        else rust_server(await daemon_binary(), repo, tmp_path / "state")
    )
    async with (
        server as origin,
        httpx.AsyncClient(
            base_url=origin, headers={"X-Harness-Client": "desktop-ui"}, trust_env=False
        ) as c,
    ):
        res = await c.post(f"/api/workspaces/{compute_workspace_id(repo)}/worktrees/history/merge")
        assert res.status_code == 409 and res.json() == {
            "code": "CONFLICT",
            "message": "Refusing to merge: protected paths in history (nested/.ENV.local)",
        }
    assert (await run_git(repo, ("rev-parse", "HEAD")))[1] == before
    assert not (repo / "nested/.ENV.local").exists()


async def test_python_and_rust_daemons_cannot_mount_each_others_live_workspace(
    tmp_path: Path,
) -> None:
    py_repo, rs_repo = tmp_path / "py-repo", tmp_path / "rs-repo"
    await init_repo(py_repo)
    await init_repo(rs_repo)
    async with (
        python_server(py_repo, tmp_path / "py-state") as py,
        httpx.AsyncClient(headers={"X-Harness-Client": "desktop-ui"}, trust_env=False) as c,
    ):
        async with rust_server(await daemon_binary(), rs_repo, tmp_path / "rs-state") as rs:
            for origin, target in [(py, rs_repo), (rs, py_repo)]:
                res = await c.post(origin + "/api/workspaces", json={"repo_root": str(target)})
                assert res.status_code == 409 and res.json()["code"] == "CONFLICT", res.text
                assert "already active" in res.json()["message"]
                mounts = await c.get(origin + "/api/workspaces")
                assert len(mounts.json()["workspaces"]) == 1
        released = await c.post(py + "/api/workspaces", json={"repo_root": str(rs_repo)})
        assert released.status_code == 200 and len(released.json()["workspaces"]) == 2
