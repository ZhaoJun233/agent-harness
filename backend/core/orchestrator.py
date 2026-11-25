"""多槽位并发编排器、抢单循环调度、手动终端启动审批挂起与全树强杀协调器。"""

from __future__ import annotations

import asyncio
from contextlib import suppress

from pydantic import BaseModel, ConfigDict

from core.events import EventBus
from core.exec_gate import prepare_manual_start
from core.manual_runner import ManualSlotContext, run_manual_slot
from core.policy import PolicyProxy
from core.policy_rules import evaluate_command
from core.pty_runner import PtyRunner
from core.slot_registry import SlotRegistry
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

DEFAULT_SLOTS = ("agent-1", "agent-2", "agent-3", "agent-4")
IDLE_POLL_SEC = 0.35
DEFER_BACKOFF_SEC = 0.25


class OrchestratorDeps(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    db: BlackboardDB
    worktrees: WorktreeManager
    hub: TerminalHub
    policy: PolicyProxy
    events: EventBus
    slots: SlotRegistry


class Orchestrator:
    def __init__(self, deps: OrchestratorDeps) -> None:
        self._db = deps.db
        self._worktrees = deps.worktrees
        self._hub = deps.hub
        self._policy = deps.policy
        self._events = deps.events
        self._slots = deps.slots
        self._worker_tasks: dict[str, asyncio.Task[None]] = {}
        self._runners: dict[str, PtyRunner] = {}
        self._running = False
        self._config = OrchestratorConfig()
        self._lock = asyncio.Lock()

    @property
    def has_active_work(self) -> bool:
        return (
            self._running
            or any(not t.done() for t in self._worker_tasks.values())
            or any(r.is_running for r in self._runners.values())
        )

    @property
    def active_agent_count(self) -> int:
        return self._slots.active_count

    @property
    def active_worktree_ids(self) -> frozenset[str]:
        return self._slots.active_worktree_ids

    @property
    def live_runner_ids(self) -> frozenset[str]:
        return frozenset(aid for aid, runner in self._runners.items() if runner.is_running)

    def _register_runner(self, agent_id: str, runner: PtyRunner | None) -> None:
        if runner is None:
            self._runners.pop(agent_id, None)
        else:
            self._runners[agent_id] = runner

    def snapshot(self) -> AgentsSnapshotResponse:
        return AgentsSnapshotResponse(
            orchestrator_running=self._running,
            auto_fix_enabled=self._config.auto_fix,
            agents=self._slots.snapshot_slots(),
        )

    async def _reset_idle_if_not_failed(self, agent_id: str, preset_id: CliPresetId) -> None:
        slot = self._slots.get_slot(agent_id)
        if slot is None or slot.status != AgentStatus.FAILED:
            await self._slots.update_slot(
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
            update_slot=self._slots.update_slot,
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
                if await execute_claimed_task(ctx, agent_id, task, config) == "deferred":
                    skip_ids.append(task.task_id)
                else:
                    skip_ids.clear()
                    await self._slots.update_slot(
                        AgentSlotState(
                            agent_id=agent_id, status=AgentStatus.IDLE, preset_id=config.preset_id
                        )
                    )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self._slots.update_slot(
                AgentSlotState(
                    agent_id=agent_id,
                    status=AgentStatus.FAILED,
                    preset_id=config.preset_id,
                    last_error=str(exc),
                )
            )
        finally:
            self._worker_tasks.pop(agent_id, None)
            if self._running and not any(not t.done() for t in self._worker_tasks.values()):
                self._running = False
            await asyncio.shield(self._reset_idle_if_not_failed(agent_id, config.preset_id))

    async def start_orchestrator(self, config: OrchestratorConfig) -> OrchestratorStateResponse:
        async with self._lock:
            if self.has_active_work:
                msg = "Orchestrator or active agent session is running"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            if config.preset_id == CliPresetId.CUSTOM and config.custom_cmd:
                decision = evaluate_command(
                    config.custom_cmd, self._worktrees.repo_root, self._worktrees.repo_root
                )
                if decision.risk_level == RiskLevel.BLOCKED:
                    raise HarnessError(ErrorCode.FORBIDDEN, decision.reason, HTTP_FORBIDDEN)
            self._config, self._running = config, True
            for sid in config.agent_ids:
                if self._slots.get_slot(sid) is None:
                    await self._slots.update_slot(AgentSlotState(agent_id=sid))
                self._worker_tasks[sid] = asyncio.create_task(self._worker_loop(sid, config))
            return OrchestratorStateResponse(
                orchestrator_running=True,
                auto_fix_enabled=config.auto_fix,
                active_agent_ids=config.agent_ids,
            )

    async def stop_orchestrator(self) -> OrchestratorStateResponse:
        async with self._lock:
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
            for slot in self._slots.snapshot_slots():
                await self._slots.update_slot(AgentSlotState(agent_id=slot.agent_id))
            return OrchestratorStateResponse(
                orchestrator_running=False,
                auto_fix_enabled=self._config.auto_fix,
                active_agent_ids=(),
            )

    async def start_manual_agent(self, agent_id: str, req: StartAgentRequest) -> AgentSlotState:
        async with self._lock:
            if self._running:
                msg = "Stop orchestrator before starting manual agents"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            current = self._worker_tasks.get(agent_id)
            if current is not None and not current.done():
                msg = f"Agent {agent_id} already has an active session"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            if any(task.task_id == agent_id for task in await self._db.list_tasks()):
                msg = f"Agent ID collides with existing task: {agent_id}"
                raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)
            approval_id, init_status = await prepare_manual_start(
                self._policy, self._worktrees.repo_root, agent_id, req
            )
            slot = AgentSlotState(agent_id=agent_id, status=init_status, preset_id=req.preset_id)
            await self._slots.update_slot(slot)
            ctx = ManualSlotContext(
                worktrees=self._worktrees,
                hub=self._hub,
                policy=self._policy,
                register_runner=self._register_runner,
                emit_slot=self._slots.update_slot,
            )
            self._worker_tasks[agent_id] = asyncio.create_task(
                run_manual_slot(ctx, agent_id, req, approval_id)
            )
            return slot

    async def kill_agent(self, agent_id: str) -> KillAgentResponse:
        runner = self._runners.get(agent_id)
        killed = False
        if self._running and agent_id in self._config.agent_ids:
            if runner is not None:
                await runner.kill()
                killed = True
            await self._policy.clear_scope(agent_id=agent_id)
            return KillAgentResponse(agent_id=agent_id, killed=killed)
        worker = self._worker_tasks.pop(agent_id, None)
        if worker is not None and not worker.done():
            worker.cancel()
            killed = True
        if runner is not None:
            await runner.kill()
            killed = True
        if worker is not None:
            with suppress(asyncio.CancelledError):
                await worker
        await self._policy.clear_scope(agent_id=agent_id)
        if self._slots.get_slot(agent_id) is not None:
            await self._slots.update_slot(
                AgentSlotState(agent_id=agent_id, status=AgentStatus.STOPPED)
            )
        return KillAgentResponse(agent_id=agent_id, killed=killed)
