from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError

from core.events import EventBus
from core.fs_browser import browse_directory
from models.errors import HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import (
    AgentStatusEvent,
    TaskDeletedEvent,
    TaskDeletedPayload,
    TaskPatch,
    TerminalClientFrame,
    WsEvent,
)
from models.schemas import AgentSlotState, AgentStatus, CliPresetId, TaskSpec, TaskStatus


def _prepare_sample_dirs(root: Path) -> str:
    (root / "alpha-repo" / ".git").mkdir(parents=True)
    (root / "beta-plain").mkdir(parents=True)
    (root / ".hidden-dir").mkdir(parents=True)
    (root / "System Volume Information").mkdir(parents=True)
    (root / "README.txt").write_text("hello", encoding="utf-8")
    return str(root.resolve())


def test_domain_models_are_frozen_and_patch_tracks_nulls() -> None:
    task = TaskSpec(
        task_id="t1",
        title="Build feature",
        prompt="Do work",
        created_at="2026-11-25T00:00:00Z",
        updated_at="2026-11-25T00:00:00Z",
    )
    assert task.status == TaskStatus.PENDING
    field_name = "title"
    with pytest.raises(ValidationError):
        setattr(task, field_name, "Mutated")

    patch = TaskPatch(worktree_id=None, status=TaskStatus.COMPLETED)
    assert patch.model_fields_set == {"worktree_id", "status"}


def test_discriminated_unions_parse_events_and_frames() -> None:
    event_adapter = TypeAdapter(WsEvent)
    slot = AgentSlotState(
        agent_id="agent-1", status=AgentStatus.RUNNING, preset_id=CliPresetId.SHELL
    )
    ev = AgentStatusEvent(payload=slot)
    parsed = event_adapter.validate_json(ev.model_dump_json())
    assert isinstance(parsed, AgentStatusEvent)
    assert parsed.payload.agent_id == "agent-1"

    del_ev = TaskDeletedEvent(payload=TaskDeletedPayload(task_id="abc"))
    parsed_del = event_adapter.validate_json(del_ev.model_dump_json())
    assert isinstance(parsed_del, TaskDeletedEvent)
    assert parsed_del.payload.task_id == "abc"

    frame_adapter = TypeAdapter(TerminalClientFrame)
    resize = frame_adapter.validate_json('{"type": "resize", "cols": 120, "rows": 36}')
    assert resize.type == "resize"


async def test_event_bus_publishes_and_drops_broken_subscribers() -> None:
    bus = EventBus()
    received: list[dict[str, object]] = []

    async def good_listener(raw: str) -> None:
        received.append(json.loads(raw))

    async def failing_listener(raw: str) -> None:
        raise RuntimeError(f"ws closed on {len(raw)}")

    unsub_good = bus.subscribe(good_listener)
    bus.subscribe(failing_listener)

    await bus.publish(TaskDeletedEvent(payload=TaskDeletedPayload(task_id="t-100")))
    assert len(received) == 1
    assert received[0]["type"] == "task_deleted"

    unsub_good()
    await bus.publish(TaskDeletedEvent(payload=TaskDeletedPayload(task_id="t-200")))
    assert len(received) == 1


async def test_fs_browser_lists_git_repos_first_and_skips_system_dirs(tmp_path: Path) -> None:
    expected_root = _prepare_sample_dirs(tmp_path)
    result = await browse_directory(str(tmp_path))
    assert result.current_path == expected_root
    assert len(result.drives) >= 1
    names = [entry.name for entry in result.entries]
    assert names == ["alpha-repo", "beta-plain"]
    assert result.entries[0].is_git_repo is True
    assert result.entries[1].is_git_repo is False

    with pytest.raises(HarnessError) as exc_info:
        await browse_directory(str(tmp_path / "does-not-exist"))
    assert exc_info.value.code == ErrorCode.NOT_FOUND
    assert exc_info.value.status_code == HTTP_NOT_FOUND
