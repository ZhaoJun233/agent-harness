"""Agent 槽位状态注册表、活跃隔离舱跟踪与审批等待状态同步器。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Sequence
from contextlib import suppress
from typing import Protocol

from core.compressor import summarize_output
from core.events import EventPublisher
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.schemas import AgentSlotState, AgentStatus, CliPresetId, TaskSpec, normalize_id_key
from models.ws import AgentStatusEvent


class _KillableRunner(Protocol):
    async def kill(self) -> None: ...


async def summarize_async(raw_output: str) -> str:
    return await asyncio.to_thread(summarize_output, raw_output)


async def emit_task_slot(
    update_slot: Callable[[AgentSlotState], Awaitable[None]],
    agent_id: str,
    status: AgentStatus,
    meta: tuple[CliPresetId, str | None, str | None, int | None],
) -> None:
    preset_id, task_id, wt_path, pid = meta
    await update_slot(
        AgentSlotState(
            agent_id=agent_id,
            status=status,
            pid=pid,
            current_task_id=task_id,
            preset_id=preset_id,
            worktree_id=task_id if wt_path else None,
            worktree_path=wt_path,
        )
    )


async def drain_killed_session(
    runner: _KillableRunner | None, target: asyncio.Task[object] | None
) -> bool:
    killed = False
    if runner is not None:
        await runner.kill()
        killed = True
    if target is not None:
        with suppress(asyncio.CancelledError):
            await target
    return killed


ACTIVE_AGENT_STATES = frozenset(
    {AgentStatus.RUNNING, AgentStatus.WAITING_APPROVAL, AgentStatus.VERIFYING}
)


class SlotRegistry:
    def __init__(self, events: EventPublisher, default_slots: Sequence[str]) -> None:
        self._events = events
        self._slots: dict[str, AgentSlotState] = {
            sid: AgentSlotState(agent_id=sid) for sid in default_slots
        }

    @property
    def active_count(self) -> int:
        return sum(1 for slot in self._slots.values() if slot.status in ACTIVE_AGENT_STATES)

    @property
    def active_worktree_ids(self) -> frozenset[str]:
        return frozenset(
            slot.worktree_id
            for slot in self._slots.values()
            if slot.status in ACTIVE_AGENT_STATES and slot.worktree_id
        )

    def snapshot_slots(self) -> tuple[AgentSlotState, ...]:
        return tuple(self._slots.values())

    def get_slot(self, agent_id: str) -> AgentSlotState | None:
        return self._slots.get(agent_id)

    async def update_slot(self, slot: AgentSlotState) -> None:
        self._slots[slot.agent_id] = slot
        await self._events.publish(AgentStatusEvent(payload=slot))

    async def sync_approval_wait(self, agent_id: str, waiting: bool, has_live_runner: bool) -> None:
        slot = self._slots.get(agent_id)
        if slot is None:
            return
        if waiting and slot.status == AgentStatus.RUNNING:
            await self.update_slot(slot.model_copy(update={"status": AgentStatus.WAITING_APPROVAL}))
        elif not waiting and slot.status == AgentStatus.WAITING_APPROVAL and has_live_runner:
            await self.update_slot(slot.model_copy(update={"status": AgentStatus.RUNNING}))

    async def clear_worktree(self, worktree_id: str) -> None:
        for sid, slot in list(self._slots.items()):
            if slot.worktree_id == worktree_id and slot.status not in ACTIVE_AGENT_STATES:
                updated = slot.model_copy(update={"worktree_id": None, "worktree_path": None})
                self._slots[sid] = updated
                await self._events.publish(AgentStatusEvent(payload=updated))


def ensure_no_manual_id_collision(
    agent_id: str,
    stopping_agents: frozenset[str],
    worker_tasks: dict[str, asyncio.Task[None]],
    tasks: Sequence[TaskSpec],
) -> None:
    target = normalize_id_key(agent_id)
    if any(normalize_id_key(aid) == target for aid in stopping_agents) or any(
        normalize_id_key(aid) == target and not t.done() for aid, t in worker_tasks.items()
    ):
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Agent {agent_id} already has an active or stopping session",
            HTTP_CONFLICT,
        )
    if any(normalize_id_key(t.task_id) == target for t in tasks):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Agent ID collides with existing task: {agent_id}", HTTP_CONFLICT
        )


def conflict_error(msg: str) -> HarnessError:
    return HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)


async def mark_slot_idle(
    slots: SlotRegistry, agent_id: str, preset_id: CliPresetId, skip_if_failed: bool = False
) -> None:
    if skip_if_failed:
        slot = slots.get_slot(agent_id)
        if slot is not None and slot.status == AgentStatus.FAILED:
            return
    await slots.update_slot(
        AgentSlotState(agent_id=agent_id, status=AgentStatus.IDLE, preset_id=preset_id)
    )


async def mark_slot_failed(
    slots: SlotRegistry, agent_id: str, preset_id: CliPresetId, exc: Exception
) -> None:
    await slots.update_slot(
        AgentSlotState(
            agent_id=agent_id,
            status=AgentStatus.FAILED,
            preset_id=preset_id,
            last_error=str(exc),
        )
    )


async def reset_slots(slots: SlotRegistry) -> None:
    for slot in slots.snapshot_slots():
        await slots.update_slot(AgentSlotState(agent_id=slot.agent_id))
