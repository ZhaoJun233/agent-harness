from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError

from core.events import EventBus
from core.fs_browser import browse_directory
from models.errors import HTTP_NOT_FOUND, ErrorCode, ErrorResponse, HarnessError
from models.requests import PolicyCheckResponse, StartAgentRequest, TaskPatch
from models.schemas import (
    AgentSlotState,
    AgentStatus,
    CliPresetId,
    OrchestratorConfig,
    RiskLevel,
    TaskSpec,
    TaskStatus,
)
from models.ws import (
    AgentStatusEvent,
    TaskDeletedEvent,
    TaskDeletedPayload,
    TerminalClientFrame,
    WsEvent,
)


def _prepare_sample_dirs(root: Path) -> tuple[str, str]:
    (root / "alpha-repo" / ".git").mkdir(parents=True)
    (root / "beta-plain").mkdir(parents=True)
    (root / ".hidden-dir").mkdir(parents=True)
    (root / "$WINDOWS.~BT").mkdir(parents=True)
    (root / "System Volume Information").mkdir(parents=True)
    readme = root / "README.txt"
    readme.write_text("hello", encoding="utf-8")
    return str(root.resolve()), str(readme.resolve())


def test_domain_models_are_frozen_and_validate_constraints() -> None:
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

    err_resp = ErrorResponse(code=ErrorCode.INTERNAL_ERROR, message="boom")
    assert err_resp.code == ErrorCode.INTERNAL_ERROR
    start_req = StartAgentRequest(preset_id=CliPresetId.CUSTOM, custom_cmd="python -V")
    assert start_req.custom_cmd == "python -V"
    check_resp = PolicyCheckResponse(risk_level=RiskLevel.SAFE, allowed=True)
    assert check_resp.reason == ""

    for invalid_fn in (
        lambda: OrchestratorConfig(agent_ids=()),
        lambda: OrchestratorConfig(agent_ids=("agent-1", "agent-1")),
        lambda: OrchestratorConfig(preset_id=CliPresetId.CUSTOM),
        lambda: StartAgentRequest(preset_id=CliPresetId.CUSTOM, custom_cmd="   "),
    ):
        with pytest.raises(ValidationError):
            invalid_fn()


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


async def test_event_bus_evicts_broken_hung_and_internally_cancelled_subscribers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("core.events.PUBLISH_TIMEOUT_SEC", 0.05)
    bus = EventBus()
    received: list[dict[str, object]] = []
    bad_invocations = 0

    async def good_listener(raw: str) -> None:
        received.append(json.loads(raw))

    async def failing_listener(raw: str) -> None:
        nonlocal bad_invocations
        bad_invocations += 1
        raise RuntimeError(f"closed {len(raw)}")

    async def hung_listener(raw: str) -> None:
        nonlocal bad_invocations
        bad_invocations += 1
        assert raw
        await asyncio.sleep(5.0)

    async def cancelled_listener(raw: str) -> None:
        nonlocal bad_invocations
        bad_invocations += 1
        assert raw
        raise asyncio.CancelledError

    unsub_good = bus.subscribe(good_listener)
    bus.subscribe(failing_listener)
    bus.subscribe(hung_listener)
    bus.subscribe(cancelled_listener)

    await bus.publish(TaskDeletedEvent(payload=TaskDeletedPayload(task_id="t-100")))
    assert len(received) == 1
    assert bad_invocations == 3

    await bus.publish(TaskDeletedEvent(payload=TaskDeletedPayload(task_id="t-101")))
    assert len(received) == 2
    assert bad_invocations == 3

    unsub_good()
    await bus.publish(TaskDeletedEvent(payload=TaskDeletedPayload(task_id="t-200")))
    assert len(received) == 2


async def test_fs_browser_lists_git_repos_first_and_validates_targets(tmp_path: Path) -> None:
    expected_root, readme_file = _prepare_sample_dirs(tmp_path)
    result = await browse_directory(str(tmp_path))
    assert result.current_path == expected_root
    assert len(result.drives) >= 1
    names = [entry.name for entry in result.entries]
    assert names == ["alpha-repo", "beta-plain"]
    assert result.entries[0].is_git_repo is True
    assert result.entries[1].is_git_repo is False

    home_res = await browse_directory(None)
    assert home_res.current_path
    root_res = await browse_directory(result.drives[0])
    assert root_res.parent_path is None

    for invalid_target in (str(tmp_path / "does-not-exist"), readme_file):
        with pytest.raises(HarnessError) as exc_info:
            await browse_directory(invalid_target)
        assert exc_info.value.code == ErrorCode.NOT_FOUND
        assert exc_info.value.status_code == HTTP_NOT_FOUND

    with pytest.raises(HarnessError) as nul_err:
        await browse_directory("bad\x00path")
    assert nul_err.value.code == ErrorCode.VALIDATION_ERROR
