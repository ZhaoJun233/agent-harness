"""M2 二轮对抗复审加固回归测试（运行时、编排并发、新建 worktree 门控与 Win32 看门狗）。"""

from __future__ import annotations

import asyncio
import sys
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace, TracebackType

import httpx
import main as backend_main
import pytest

from core.events import EventBus
from core.exec_gate import prepare_manual_start
from core.orchestrator import Orchestrator, OrchestratorDeps
from core.policy import PolicyProxy, PolicySubject
from core.runtime import WorkspaceRuntime
from core.slot_registry import SlotRegistry
from core.terminal_hub import TerminalHub
from core.workspace_registry import WorkspaceRegistry, get_session_or_404
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, ResolveApprovalRequest, StartAgentRequest
from models.schemas import AgentStatus, CliPresetId


@pytest.mark.asyncio
async def test_orchestrator_serializes_concurrent_manual_starts(tmp_path: Path) -> None:
    events = EventBus()
    policy = PolicyProxy(events)
    slots = SlotRegistry(events, ("agent-1",))
    async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as db:
        orch = Orchestrator(
            OrchestratorDeps(
                db=db,
                worktrees=WorktreeManager(tmp_path),
                hub=TerminalHub(policy),
                policy=policy,
                events=events,
                slots=slots,
            )
        )
        req = StartAgentRequest(preset_id=CliPresetId.CUSTOM, custom_cmd="echo hi")
        results = await asyncio.gather(
            orch.start_manual_agent("agent-1", req),
            orch.start_manual_agent("agent-1", req),
            return_exceptions=True,
        )
        conflicts = [
            r for r in results if isinstance(r, HarnessError) and r.code == ErrorCode.CONFLICT
        ]
        assert len(conflicts) == 1
        await orch.kill_agent("agent-1")


@pytest.mark.asyncio
async def test_runtime_switch_workspace_closes_new_stack_on_shutdown_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ws1, ws2 = tmp_path / "ws1", tmp_path / "ws2"
    ws1.mkdir()
    ws2.mkdir()
    runtime = WorkspaceRuntime(ws1)
    await runtime.startup()
    original_shutdown = runtime.shutdown
    aexit_calls: list[bool] = []
    orig_aexit = BlackboardDB.__aexit__

    async def _tracked_aexit(
        self: BlackboardDB,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        aexit_calls.append(True)
        await orig_aexit(self, exc_type, exc_val, exc_tb)

    async def _fail_shutdown() -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr(BlackboardDB, "__aexit__", _tracked_aexit)
    monkeypatch.setattr(runtime, "shutdown", _fail_shutdown)
    with pytest.raises(RuntimeError, match="boom"):
        await runtime.switch_workspace(ws2)
    assert len(aexit_calls) == 1
    monkeypatch.setattr(runtime, "shutdown", original_shutdown)
    await original_shutdown()


@pytest.mark.asyncio
async def test_prepare_manual_start_fresh_worktree_and_policy_wait_cancel(tmp_path: Path) -> None:
    events, entered = EventBus(), asyncio.Event()
    resolved_payloads: list[str] = []

    async def _on_event(raw: str) -> None:
        if '"approval_resolved"' in raw:
            resolved_payloads.append(raw)

    async def _slow_wait(_aid: str, _tid: str | None, waiting: bool) -> None:
        if waiting:
            entered.set()
            await asyncio.sleep(5)

    unsub = events.subscribe(_on_event)
    policy = PolicyProxy(events, on_wait_change=_slow_wait)
    try:
        req = StartAgentRequest(
            preset_id=CliPresetId.CUSTOM, custom_cmd="echo hello", use_worktree=True
        )
        approval_id, status = await prepare_manual_start(policy, tmp_path, "agent-fresh", req)
        assert approval_id is None and status == AgentStatus.RUNNING
        subject = PolicySubject(agent_id="agent-1", workspace_root=tmp_path)
        _, pending = await policy.evaluate(subject, "git push origin main", tmp_path)
        assert pending is not None
        wait_task = asyncio.create_task(policy.wait_for_approval(pending.request_id))
        await entered.wait()
        wait_task.cancel()
        with suppress(asyncio.CancelledError):
            await wait_task
        await asyncio.sleep(0.02)
        assert policy.list_pending() == []
        assert any(pending.request_id in raw for raw in resolved_payloads)
    finally:
        unsub()


@pytest.mark.asyncio
async def test_hook_overrides_spoofed_task_id_and_win32_access_denied(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    app = backend_main.create_app(tmp_path)
    async with app.router.lifespan_context(app):
        reg: WorkspaceRegistry = app.state.registry
        ws = reg.active_workspace_id
        assert ws is not None
        sess = get_session_or_404(reg, ws)
        other = await sess.board.create_task(CreateTaskRequest(title="t2", prompt="p2"))
        subj = PolicySubject(agent_id="agent-2", task_id=other.task_id, workspace_root=tmp_path)
        _, req = await sess.policy.evaluate(subj, "git push origin main", tmp_path)
        assert req is not None
        await sess.policy.resolve_approval(
            req.request_id, ResolveApprovalRequest(approved=True, allow_task_similar=True)
        )
        pending_ready = asyncio.Event()

        async def _on_req(raw: str) -> None:
            if '"approval_required"' in raw:
                pending_ready.set()

        unsub = reg.events.subscribe(_on_req)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            ui = {"X-Harness-Client": "desktop-ui"}
            cmd = f'"{sys.executable}" -c "import time; time.sleep(5)"'
            await client.post(
                f"/api/workspaces/{ws}/agents/agent-1/start",
                headers=ui,
                json={"preset_id": "custom", "custom_cmd": cmd},
            )
            payload = {
                "agent_id": "agent-1",
                "task_id": other.task_id,
                "command": "git push origin main",
                "cwd": str(tmp_path),
            }
            chk = asyncio.create_task(
                client.post(
                    "/api/policy/check",
                    headers={"X-Harness-Client": "cli-hook"},
                    json=payload,
                )
            )
            await asyncio.wait_for(pending_ready.wait(), timeout=5.0)
            pending_req = sess.policy.list_pending()[0]
            assert pending_req.task_id is None
            await sess.policy.resolve_approval(
                pending_req.request_id, ResolveApprovalRequest(approved=False)
            )
            resp = await chk
            assert resp.status_code == 200 and resp.json()["allowed"] is False
            await client.post(f"/api/workspaces/{ws}/agents/agent-1/kill", headers=ui)
        unsub()

    def _open_proc(*_args: object) -> int:
        return 0

    fake_k32 = SimpleNamespace(OpenProcess=_open_proc)
    monkeypatch.setattr("main.sys.platform", "win32")
    monkeypatch.setattr("main._get_win32_kernel32", lambda: fake_k32)
    monkeypatch.setattr("main.ctypes.get_last_error", lambda: 5, raising=False)
    assert backend_main.is_parent_alive_sync(1234) is True
    monkeypatch.setattr("main.ctypes.get_last_error", lambda: 87, raising=False)
    assert backend_main.is_parent_alive_sync(1234) is False
