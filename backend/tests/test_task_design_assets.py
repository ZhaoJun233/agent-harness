import asyncio
import json
import os
import stat
from pathlib import Path

import pytest
from tests.preview_test_helpers import init_git_repo, sample_design_note_payload

from core.cdp_capture import CdpCaptureOutcome
from core.cdp_helpers import PNG_SIGNATURE, write_capture_png_sync
from core.git_ops import run_git
from core.preview_notes import write_design_note
from core.task_design_assets import materialize_design_assets
from core.workspace_registry import WorkspaceRegistry
from models.design_assets import DesignAssets
from models.preview import CreateDesignNoteRequest
from models.requests import CreateTaskRequest
from models.schemas import CliPresetId, OrchestratorConfig, TaskStatus


@pytest.mark.skipif(os.name != "posix", reason="POSIX permission bits")
def test_attachment_copies_never_broaden_source_mode(tmp_path: Path) -> None:
    repo, worktree = tmp_path / "repo", tmp_path / "worktree"
    assets = DesignAssets(
        note=".harness/design-notes/dn-0123456789ab.md",
        screenshot=".harness/design-captures/cap-0123456789ab.png",
    )
    assert assets.screenshot
    for rel, mode in ((assets.note, 0o400), (assets.screenshot, 0o600)):
        src = repo / rel
        src.parent.mkdir(parents=True)
        src.write_bytes(b"fixture")
        src.chmod(mode)
    old_mask = os.umask(0o022)
    try:
        materialize_design_assets(repo, worktree, assets)
    finally:
        os.umask(old_mask)
    for rel, mode in ((assets.note, 0o400), (assets.screenshot, 0o600)):
        assert stat.S_IMODE((worktree / rel).stat().st_mode) == mode
        assert (worktree / rel).read_bytes() == b"fixture"


async def test_terminal_references_selected_files_without_depending_on_cwd(tmp_path: Path) -> None:
    repo = tmp_path / "repo  with spaces"
    await init_git_repo(repo)
    req = CreateDesignNoteRequest.model_validate(sample_design_note_payload())
    other = await write_design_note(repo, req)
    shot = ".harness/design-captures/cap-abcdef012345.png"
    note = await write_design_note(
        repo, req, CdpCaptureOutcome(status="captured", screenshot_rel_path=shot)
    )
    assert f'"{(repo / note.rel_path).as_posix()}"' in note.terminal_prompt
    assert f'"{(repo / shot).as_posix()}"' in note.terminal_prompt
    assert repo.as_posix() not in note.task_prompt and other.rel_path not in note.terminal_prompt


async def test_task_can_read_only_selected_attachments_from_its_worktree(tmp_path: Path) -> None:
    repo = tmp_path / "design"
    await init_git_repo(repo)
    note_req = CreateDesignNoteRequest.model_validate(sample_design_note_payload())
    other = await write_design_note(repo, note_req)
    cap = "cap-123456789abc"
    rel = f".harness/design-captures/{cap}.png"
    await asyncio.to_thread(write_capture_png_sync, repo, cap, PNG_SIGNATURE + b"fixture")
    note = await write_design_note(
        repo, note_req, CdpCaptureOutcome(status="captured", screenshot_rel_path=rel)
    )
    reg = WorkspaceRegistry(repo)
    await reg.startup()
    try:
        (session,) = reg.sessions
        task = await session.board.create_task(
            CreateTaskRequest(
                title="design",
                prompt=note.task_prompt,
                design_assets=DesignAssets(note=note.rel_path, screenshot=rel),
            )
        )
        cmd = f"git hash-object {note.rel_path} {rel}"
        settled = asyncio.Event()

        async def on_event(raw: str) -> None:
            evt = json.loads(raw)
            if evt["type"] == "task_updated" and evt["payload"]["status"] in {
                "COMPLETED",
                "FAILED",
            }:
                settled.set()

        reg.events.subscribe(on_event)
        await session.orchestrator.start_orchestrator(
            OrchestratorConfig(
                agent_ids=("agent-1",), preset_id=CliPresetId.CUSTOM, custom_cmd=cmd, auto_fix=False
            )
        )
        await asyncio.wait_for(settled.wait(), 20)
        (row,) = await session.board.list_tasks()
        assert row.task_id == task.task_id and row.status == TaskStatus.COMPLETED, (
            row.summary_result
        )
        assert row.worktree_path
        wt = Path(row.worktree_path)
        for path in (note.rel_path, rel):
            assert await asyncio.to_thread((wt / path).read_bytes) == await asyncio.to_thread(
                (repo / path).read_bytes
            )
        assert not await asyncio.to_thread((wt / other.rel_path).exists)
        assert not (await run_git(wt, ("ls-files", "--", ".harness")))[1].strip()
    finally:
        await reg.shutdown()
