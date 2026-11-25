"""Agent 槽位状态注册表、活跃隔离舱跟踪与审批等待状态同步器。"""

from __future__ import annotations

from collections.abc import Sequence

from core.events import EventBus
from models.schemas import AgentSlotState, AgentStatus
from models.ws import AgentStatusEvent

ACTIVE_AGENT_STATES = frozenset(
    {AgentStatus.RUNNING, AgentStatus.WAITING_APPROVAL, AgentStatus.VERIFYING}
)


class SlotRegistry:
    def __init__(self, events: EventBus, default_slots: Sequence[str]) -> None:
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
