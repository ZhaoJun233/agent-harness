import asyncio
import threading
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from tests.preview_test_helpers import init_git_repo, sample_design_note_payload

from core import open_workspaces_store, task_executor
from core.preview_notes import write_design_note
from core.task_design_assets import materialize_design_assets
from core.workspace_registry import WorkspaceRegistry
from models.design_assets import DesignAssets
from models.errors import HarnessError
from models.preview import CreateDesignNoteRequest
from models.requests import CreateTaskRequest, RetryTaskRequest
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus
from models.ws import WorkspacesChangedEvent


async def test_attachment_stop_joins_copy_before_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    req = CreateDesignNoteRequest.model_validate(sample_design_note_payload())
    note = await write_design_note(repo, req)
    started, release = threading.Event(), threading.Event()

    def paused_copy(root: Path, wt: Path, assets: DesignAssets) -> None:
        started.set()
        assert release.wait(15)
        materialize_design_assets(root, wt, assets)

    monkeypatch.setattr(task_executor, "materialize_design_assets", paused_copy)
    reg = WorkspaceRegistry(repo)
    await reg.startup()
    try:
        (session,) = reg.sessions
        task = await session.board.create_task(
            CreateTaskRequest(
                title="design",
                prompt=note.task_prompt,
                design_assets=DesignAssets(note=note.rel_path),
            )
        )
        await session.orchestrator.start_orchestrator(
            OrchestratorConfig(
                agent_ids=("agent-1",), preset_id=CliPresetId.CUSTOM, custom_cmd="git status"
            )
        )
        assert await asyncio.to_thread(started.wait, 10)
        teardown = AsyncMock(side_effect=AssertionError("preparing worktree reached teardown"))
        with monkeypatch.context() as patch:
            patch.setattr(session.worktree, "_execute_teardown", teardown)
            with pytest.raises(HarnessError) as busy:
                await session.worktree_ops.remove_worktree(task.task_id)
            assert busy.value.status_code == 409
            teardown.assert_not_awaited()
        stop = asyncio.create_task(session.orchestrator.stop_orchestrator())
        await asyncio.wait([stop], timeout=1)
        assert not stop.done()
        release.set()
        await stop
        (failed,) = await session.board.list_tasks()
        assert failed.status == TaskStatus.FAILED
        retry = await session.board.retry_task(task.task_id, RetryTaskRequest())
        assert retry.status == TaskStatus.PENDING
        assert not await asyncio.to_thread((repo / ".harness/worktrees" / task.task_id).exists)
    finally:
        release.set()
        await reg.shutdown()


async def test_committed_close_publishes_once_despite_cleanup_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    reg = WorkspaceRegistry(tmp_path)
    snapshot = await reg.startup()
    (session,) = reg.sessions
    updates: list[WorkspacesChangedEvent] = []

    async def record(raw: str) -> None:
        updates.append(WorkspacesChangedEvent.model_validate_json(raw))

    reg.events.subscribe(record)
    monkeypatch.setattr(reg.preview, "close_workspace_sessions", AsyncMock(side_effect=OSError))
    try:
        with pytest.raises(OSError):
            await reg.close_workspace(session.workspace_id)
        (event,) = updates
        assert event.payload.revision == snapshot.revision + 1
        assert event.payload.workspaces == () and event.payload.active_workspace_id is None
        with pytest.raises(HarnessError) as missing:
            await reg.close_workspace(session.workspace_id)
        assert missing.value.status_code == 404 and len(updates) == 1
    finally:
        await reg.shutdown()


async def test_retiring_session_keeps_capacity_until_resources_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    roots = [tmp_path / str(i) for i in range(9)]
    for path in roots:
        await asyncio.to_thread(path.mkdir)
    reg = WorkspaceRegistry(roots[0])
    await reg.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    close: asyncio.Task[object] | None = None

    async def pause(_ws_id: str) -> None:
        entered.set()
        await release.wait()

    monkeypatch.setattr(reg.preview, "close_workspace_sessions", pause)
    try:
        for path in roots[1:8]:
            await reg.open_workspace(path)
        retired = reg.sessions[-1]
        close = asyncio.create_task(reg.close_workspace(retired.workspace_id))
        await asyncio.wait_for(entered.wait(), 5)
        assert await retired.board.list_tasks() == []
        with pytest.raises(HarnessError) as busy:
            await asyncio.wait_for(reg.open_workspace(roots[8]), 3)
        assert busy.value.status_code == 409
        assert len((await reg.open_workspace(roots[0])).workspaces) == 7
        release.set()
        await close
        assert len((await reg.open_workspace(roots[8])).workspaces) == 8
    finally:
        release.set()
        if close is not None:
            await asyncio.gather(close, return_exceptions=True)
        await reg.shutdown()


async def test_persisted_close_survives_shutdown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    a, b = tmp_path / "A", tmp_path / "B"
    for repo in (a, b):
        await init_git_repo(repo)
    reg = WorkspaceRegistry(a, recent_store_path=tmp_path / "recent.json")
    await reg.startup()
    entered, release = asyncio.Event(), asyncio.Event()
    close_previews = reg.preview.close_workspace_sessions

    async def paused_close(ws_id: str) -> None:
        entered.set()
        await release.wait()
        await close_previews(ws_id)

    monkeypatch.setattr(reg.preview, "close_workspace_sessions", paused_close)
    try:
        ws = (await reg.open_workspace(b)).active_workspace_id
        assert ws
        close = asyncio.create_task(reg.close_workspace(ws))
        await asyncio.wait_for(entered.wait(), 5)
        shutdown = asyncio.create_task(reg.shutdown())
        await asyncio.sleep(0)
        release.set()
        await shutdown
        assert (await close).closed
    finally:
        release.set()
        await reg.shutdown()
    restarted = WorkspaceRegistry(a, recent_store_path=tmp_path / "recent.json")
    await restarted.startup()
    try:
        assert [s.repo_root for s in restarted.sessions] == [a]
    finally:
        await restarted.shutdown()


async def test_failed_manifest_write_keeps_session_usable(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    reg = WorkspaceRegistry(repo, recent_store_path=tmp_path / "recent.json")
    await reg.startup()
    try:
        (session,) = reg.sessions
        manifest = tmp_path / "open_workspaces.json"
        await asyncio.to_thread(manifest.rename, tmp_path / "before.json")
        await asyncio.to_thread(manifest.mkdir)
        with pytest.raises(HarnessError) as exc:
            await reg.close_workspace(session.workspace_id)
        assert exc.value.status_code == 409 and reg.sessions == (session,)
        async with session.drain_gate.track():
            assert await session.board.list_tasks() == []
        await asyncio.to_thread(manifest.rmdir)
        assert (await reg.close_workspace(session.workspace_id)).closed
        assert (await open_workspaces_store.load_open_workspaces(manifest)).open_roots == ()
    finally:
        await reg.shutdown()
