"""多槽位并发编排器、抢单循环调度、手动终端启动审批挂起与全树强杀协调器。"""

from __future__ import annotations

import asyncio
from contextlib import suppress

from core.exec_gate import (
    DEFAULT_SLOTS as DEFAULT_SLOTS,
)
from core.exec_gate import (
    DEFER_BACKOFF_SEC,
    IDLE_POLL_SEC,
    ensure_custom_cmd_allowed,
)
from core.exec_gate import (
    OrchestratorDeps as OrchestratorDeps,
)
from core.manual_runner import ManualSlotContext, prepare_and_spawn_manual
from core.pty_runner import PtyRunner
from core.task_executor import TaskExecContext, TaskExecOutcome, execute_claimed_task
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.requests import (
    AgentsSnapshotResponse,
    KillAgentResponse,
    OrchestratorStateResponse,
    StartAgentRequest,
)
from models.schemas import AgentSlotState, AgentStatus, CliPresetId, OrchestratorConfig


def _conflict(msg: str) -> HarnessError:
    return HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)


class Orchestrator:
    def __init__(self, deps: OrchestratorDeps) -> None:
        self._db = deps.db
        self._worktrees = deps.worktrees
        self._hub = deps.hub
        self._policy = deps.policy
        self._events = deps.events
        self._slots = deps.slots
        self._api_port = deps.api_port
        self._worker_tasks: dict[str, asyncio.Task[None]] = {}
        self._active_execs: dict[str, asyncio.Task[TaskExecOutcome]] = {}
        self._runners: dict[str, PtyRunner] = {}
        self._running = False
        self._closed = False
        self._config = OrchestratorConfig()
        self._lock = asyncio.Lock()

    @property
    def has_active_work(self) -> bool:
        return (
            self._running
            or any(not t.done() for t in self._worker_tasks.values())
            or any(not t.done() for t in self._active_execs.values())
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

    async def _run_claimed_in_slot(
        self, ctx: TaskExecContext, agent_id: str, config: OrchestratorConfig, skip_ids: list[str]
    ) -> None:
        task = await self._db.claim_next_task(agent_id, skip_ids)
        if task is None:
            delay = DEFER_BACKOFF_SEC if skip_ids else IDLE_POLL_SEC
            skip_ids.clear()
            await asyncio.sleep(delay)
            return
        exec_task = asyncio.create_task(execute_claimed_task(ctx, agent_id, task, config))
        self._active_execs[agent_id] = exec_task
        try:
            outcome = await exec_task
        except asyncio.CancelledError:
            if not self._running:
                raise
            skip_ids.clear()
            await self._reset_idle_if_not_failed(agent_id, config.preset_id)
            return
        finally:
            self._active_execs.pop(agent_id, None)
        if outcome == "deferred":
            skip_ids.append(task.task_id)
            return
        skip_ids.clear()
        idle = AgentSlotState(
            agent_id=agent_id, status=AgentStatus.IDLE, preset_id=config.preset_id
        )
        await self._slots.update_slot(idle)

    async def _worker_loop(self, agent_id: str, config: OrchestratorConfig) -> None:
        ctx = TaskExecContext(
            db=self._db,
            worktrees=self._worktrees,
            events=self._events,
            hub=self._hub,
            policy=self._policy,
            register_runner=self._register_runner,
            update_slot=self._slots.update_slot,
            api_port=self._api_port,
        )
        skip_ids: list[str] = []
        try:
            while self._running:
                await self._run_claimed_in_slot(ctx, agent_id, config, skip_ids)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            err = AgentSlotState(
                agent_id=agent_id,
                status=AgentStatus.FAILED,
                preset_id=config.preset_id,
                last_error=str(exc),
            )
            await self._slots.update_slot(err)
        finally:
            self._worker_tasks.pop(agent_id, None)
            if self._running and not any(not t.done() for t in self._worker_tasks.values()):
                self._running = False
            await asyncio.shield(self._reset_idle_if_not_failed(agent_id, config.preset_id))

    async def start_orchestrator(self, config: OrchestratorConfig) -> OrchestratorStateResponse:
        async with self._lock:
            if self._closed or self.has_active_work:
                raise _conflict("Workspace closing or active session running")
            if config.preset_id == CliPresetId.CUSTOM and config.custom_cmd:
                await asyncio.to_thread(
                    ensure_custom_cmd_allowed,
                    config.custom_cmd,
                    self._worktrees.repo_root,
                    self._api_port,
                )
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

    async def stop_orchestrator(self, close: bool = False) -> OrchestratorStateResponse:
        async with self._lock:
            self._running = False
            self._closed = self._closed or close
            w_tasks = [t for t in self._worker_tasks.values() if not t.done()]
            e_tasks = [t for t in self._active_execs.values() if not t.done()]
            for t in (*w_tasks, *e_tasks):
                t.cancel()
            for r in list(self._runners.values()):
                await r.kill()
            if w_tasks:
                await asyncio.gather(*w_tasks, return_exceptions=True)
            if e_tasks:
                await asyncio.gather(*e_tasks, return_exceptions=True)
            self._worker_tasks.clear()
            self._active_execs.clear()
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
            if self._closed or self._running:
                raise _conflict("Stop orchestrator before starting manual agents")
            cur = self._worker_tasks.get(agent_id)
            if cur is not None and not cur.done():
                raise _conflict(f"Agent {agent_id} already has an active session")
            if any(t.task_id == agent_id for t in await self._db.list_tasks()):
                raise _conflict(f"Agent ID collides with existing task: {agent_id}")
            ctx = ManualSlotContext(
                worktrees=self._worktrees,
                hub=self._hub,
                policy=self._policy,
                register_runner=self._register_runner,
                emit_slot=self._slots.update_slot,
                api_port=self._api_port,
            )
            return await prepare_and_spawn_manual(ctx, agent_id, req, self._worker_tasks)

    async def kill_agent(self, agent_id: str) -> KillAgentResponse:
        async with self._lock:
            is_orch = self._running and agent_id in self._config.agent_ids
            runner = self._runners.get(agent_id)
            target = (
                self._active_execs.get(agent_id)
                if is_orch
                else self._worker_tasks.pop(agent_id, None)
            )
            killed = target is not None and not target.done()
            if killed and target is not None:
                target.cancel()
        if runner is not None:
            await runner.kill()
            killed = True
        if target is not None:
            with suppress(asyncio.CancelledError):
                await target
        await self._policy.clear_scope(agent_id=agent_id)
        if not is_orch and self._slots.get_slot(agent_id) is not None:
            await self._slots.update_slot(
                AgentSlotState(agent_id=agent_id, status=AgentStatus.STOPPED)
            )
        return KillAgentResponse(agent_id=agent_id, killed=killed)
