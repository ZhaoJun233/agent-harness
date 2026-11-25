"""多槽位并发编排器、抢单循环调度、手动终端启动审批挂起与全树强杀协调器。"""

from __future__ import annotations

import asyncio
from contextlib import suppress

from pydantic import BaseModel, ConfigDict

from core.events import EventBus
from core.manual_runner import ManualSlotContext, run_manual_slot
from core.policy import PolicyProxy, PolicySubject
from core.pty_runner import PtyRunner
from core.task_executor import TaskExecContext, execute_claimed_task
from core.terminal_hub import TerminalHub
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.errors import HTTP_CONFLICT, HTTP_FORBIDDEN, ErrorCode, HarnessError
from models.requests import (
    AgentsSnapshotResponse,
    KillAgentResponse,
    OrchestratorStateResponse,
    StartAgentRequest,
)
from models.schemas import (
    AgentSlotState,
    AgentStatus,
    CliPresetId,
    OrchestratorConfig,
    RiskLevel,
)
from models.ws import AgentStatusEvent

DEFAULT_SLOTS = ("agent-1", "agent-2", "agent-3", "agent-4")
IDLE_POLL_SEC = 0.35
DEFER_BACKOFF_SEC = 0.25
ACTIVE_AGENT_STATES = frozenset(
    {AgentStatus.RUNNING, AgentStatus.WAITING_APPROVAL, AgentStatus.VERIFYING}
)


class OrchestratorDeps(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    db: BlackboardDB
    worktrees: WorktreeManager
    hub: TerminalHub
    policy: PolicyProxy
    events: EventBus


class Orchestrator:
    def __init__(self, deps: OrchestratorDeps) -> None:
        self._db = deps.db
        self._worktrees = deps.worktrees
        self._hub = deps.hub
        self._policy = deps.policy
        self._events = deps.events
        self._slots: dict[str, AgentSlotState] = {
            sid: AgentSlotState(agent_id=sid) for sid in DEFAULT_SLOTS
        }
        self._worker_tasks: dict[str, asyncio.Task[None]] = {}
        self._runners: dict[str, PtyRunner] = {}
        self._running = False
        self._config = OrchestratorConfig()

    @property
    def has_active_work(self) -> bool:
        return (
            self._running
            or any(not t.done() for t in self._worker_tasks.values())
            or any(r.is_running for r in self._runners.values())
        )

    @property
    def active_agent_count(self) -> int:
        return sum(1 for slot in self._slots.values() if slot.status in ACTIVE_AGENT_STATES)

    @property
    def active_worktree_ids(self) -> frozenset[str]:
        return frozenset(
            slot.worktree_id
            for slot in self._slots.values()
            if slot.status in ACTIVE_AGENT_STATES and slot.worktree_id
        )

    def _register_runner(self, agent_id: str, runner: PtyRunner | None) -> None:
        if runner is None:
            self._runners.pop(agent_id, None)
        else:
            self._runners[agent_id] = runner

    async def _set_slot(self, slot: AgentSlotState) -> None:
        self._slots[slot.agent_id] = slot
        await self._events.publish(AgentStatusEvent(payload=slot))

    def snapshot(self) -> AgentsSnapshotResponse:
        return AgentsSnapshotResponse(
            orchestrator_running=self._running,
            auto_fix_enabled=self._config.auto_fix,
            agents=tuple(self._slots.values()),
        )

    async def _reset_idle_if_not_failed(self, agent_id: str, preset_id: CliPresetId) -> None:
        slot = self._slots.get(agent_id)
        if slot is None or slot.status != AgentStatus.FAILED:
            await self._set_slot(
                AgentSlotState(agent_id=agent_id, status=AgentStatus.IDLE, preset_id=preset_id)
            )

    async def _worker_loop(self, agent_id: str, config: OrchestratorConfig) -> None:
        ctx = TaskExecContext(
            db=self._db,
            worktrees=self._worktrees,
            events=self._events,
            hub=self._hub,
            policy=self._policy,
            register_runner=self._register_runner,
            update_slot=self._set_slot,
        )
        skip_ids: list[str] = []
        try:
            while self._running:
                task = await self._db.claim_next_task(agent_id, skip_ids)
                if task is None:
                    delay = DEFER_BACKOFF_SEC if skip_ids else IDLE_POLL_SEC
                    skip_ids.clear()
                    await asyncio.sleep(delay)
                    continue
                outcome = await execute_claimed_task(ctx, agent_id, task, config)
                if outcome == "deferred":
                    skip_ids.append(task.task_id)
                else:
                    skip_ids.clear()
                    await self._set_slot(
                        AgentSlotState(
                            agent_id=agent_id, status=AgentStatus.IDLE, preset_id=config.preset_id
                        )
                    )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self._set_slot(
                AgentSlotState(
                    agent_id=agent_id,
                    status=AgentStatus.FAILED,
                    preset_id=config.preset_id,
                    last_error=str(exc),
                )
            )
        finally:
            await asyncio.shield(self._reset_idle_if_not_failed(agent_id, config.preset_id))

    async def start_orchestrator(self, config: OrchestratorConfig) -> OrchestratorStateResponse:
        if self._running:
            raise HarnessError(ErrorCode.CONFLICT, "Orchestrator is already running", HTTP_CONFLICT)
        self._config = config
        self._running = True
        for sid in config.agent_ids:
            self._slots.setdefault(sid, AgentSlotState(agent_id=sid))
            existing = self._worker_tasks.get(sid)
            if existing is not None and not existing.done():
                existing.cancel()
                with suppress(asyncio.CancelledError):
                    await existing
            self._worker_tasks[sid] = asyncio.create_task(self._worker_loop(sid, config))
        return OrchestratorStateResponse(
            orchestrator_running=True,
            auto_fix_enabled=config.auto_fix,
            active_agent_ids=config.agent_ids,
        )

    async def stop_orchestrator(self) -> OrchestratorStateResponse:
        self._running = False
        tasks = [t for t in self._worker_tasks.values() if not t.done()]
        for task in tasks:
            task.cancel()
        for runner in list(self._runners.values()):
            await runner.kill()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._worker_tasks.clear()
        await self._policy.clear_scope()
        for sid in list(self._slots):
            await self._set_slot(AgentSlotState(agent_id=sid, status=AgentStatus.IDLE))
        return OrchestratorStateResponse(
            orchestrator_running=False,
            auto_fix_enabled=self._config.auto_fix,
            active_agent_ids=(),
        )

    async def start_manual_agent(self, agent_id: str, req: StartAgentRequest) -> AgentSlotState:
        current = self._worker_tasks.get(agent_id)
        if current is not None and not current.done():
            raise HarnessError(
                ErrorCode.CONFLICT, f"Agent {agent_id} already has an active session", HTTP_CONFLICT
            )
        approval_id: str | None = None
        init_status = AgentStatus.RUNNING
        if req.preset_id == CliPresetId.CUSTOM and req.custom_cmd:
            subject = PolicySubject(
                agent_id=agent_id, task_id=None, workspace_root=self._worktrees.repo_root
            )
            decision, pending = await self._policy.evaluate(
                subject, req.custom_cmd, self._worktrees.repo_root
            )
            if decision.risk_level == RiskLevel.BLOCKED:
                raise HarnessError(ErrorCode.FORBIDDEN, decision.reason, HTTP_FORBIDDEN)
            if decision.risk_level == RiskLevel.REQUIRES_APPROVAL and pending is not None:
                approval_id = pending.request_id
                init_status = AgentStatus.WAITING_APPROVAL
        slot = AgentSlotState(agent_id=agent_id, status=init_status, preset_id=req.preset_id)
        await self._set_slot(slot)
        manual_ctx = ManualSlotContext(
            worktrees=self._worktrees,
            hub=self._hub,
            policy=self._policy,
            register_runner=self._register_runner,
            emit_slot=self._set_slot,
        )
        self._worker_tasks[agent_id] = asyncio.create_task(
            run_manual_slot(manual_ctx, agent_id, req, approval_id)
        )
        return slot

    async def kill_agent(self, agent_id: str) -> KillAgentResponse:
        runner = self._runners.get(agent_id)
        killed = False
        if runner is not None:
            await runner.kill()
            killed = True
        worker = self._worker_tasks.pop(agent_id, None)
        if worker is not None and not worker.done():
            worker.cancel()
            with suppress(asyncio.CancelledError):
                await worker
            killed = True
        await self._policy.clear_scope(agent_id=agent_id)
        await self._set_slot(AgentSlotState(agent_id=agent_id, status=AgentStatus.STOPPED))
        return KillAgentResponse(agent_id=agent_id, killed=killed)
