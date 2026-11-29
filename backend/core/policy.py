"""基于 EventBus 的安全审批状态机与任务级同类操作免问缓存。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from pydantic import BaseModel, ConfigDict

from core.events import EventPublisher
from core.local_endpoint import DEFAULT_PORT
from core.policy_rules import PolicyDecision, evaluate_command
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import ResolveApprovalRequest
from models.schemas import ApprovalRequest, RiskLevel
from models.ws import ApprovalRequiredEvent, ApprovalResolvedEvent

MAX_ENTRY_RETENTION = 256


class PolicySubject(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    agent_id: str
    task_id: str | None = None
    workspace_root: Path
    worktree_root: Path | None = None


class _PendingEntry:
    def __init__(
        self,
        request: ApprovalRequest,
        future: asyncio.Future[ApprovalRequest],
        created_seq: int,
        scope_gen: int = 0,
    ) -> None:
        self.request = request
        self.future = future
        self.created_seq = created_seq
        self.scope_gen = scope_gen


def _utc_now() -> str:
    return datetime.now(UTC).isoformat()


ApprovalWaitCallback = Callable[[str, str | None, bool], Awaitable[None]]


class PolicyProxy:
    def __init__(
        self,
        events: EventPublisher,
        on_wait_change: ApprovalWaitCallback | None = None,
        api_port: int = DEFAULT_PORT,
    ) -> None:
        self._events = events
        self._on_wait_change = on_wait_change
        self._api_port = api_port
        self._entries: dict[str, _PendingEntry] = {}
        self._task_allow_cache: set[tuple[str, str, str]] = set()
        self._seq = 0
        self._scope_gen = 0
        self._closed = False

    @property
    def is_closed(self) -> bool:
        return self._closed

    async def evaluate(
        self, subject: PolicySubject, command: str, cwd: Path
    ) -> tuple[PolicyDecision, ApprovalRequest | None]:
        if self._closed:
            raise HarnessError(ErrorCode.CONFLICT, "Workspace session is closing", HTTP_CONFLICT)
        decision = await asyncio.to_thread(
            evaluate_command,
            command,
            cwd,
            subject.workspace_root,
            subject.worktree_root,
            self._api_port,
        )
        if self._closed:
            raise HarnessError(ErrorCode.CONFLICT, "Workspace session is closing", HTTP_CONFLICT)
        if decision.risk_level != RiskLevel.REQUIRES_APPROVAL:
            return decision, None
        cache_key = (
            (subject.agent_id, subject.task_id, decision.action_type) if subject.task_id else None
        )
        if cache_key is not None and cache_key in self._task_allow_cache:
            return (
                PolicyDecision(
                    risk_level=RiskLevel.SAFE,
                    action_type=decision.action_type,
                    reason=f"Cached task-level approval for '{decision.action_type}'",
                ),
                None,
            )
        req = ApprovalRequest(
            request_id=uuid4().hex[:12],
            agent_id=subject.agent_id,
            task_id=subject.task_id,
            action_type=decision.action_type,
            command=command,
            cwd=str(cwd),
            reason=decision.reason,
            approved=None,
            allow_task_similar=False,
            created_at=_utc_now(),
        )
        loop = asyncio.get_running_loop()
        self._seq += 1
        self._entries[req.request_id] = _PendingEntry(
            req, loop.create_future(), self._seq, self._scope_gen
        )
        try:
            await self._events.publish(ApprovalRequiredEvent(payload=req))
        except asyncio.CancelledError:
            entry = self._entries.pop(req.request_id, None)
            if entry is not None and not entry.future.done():
                denied = req.model_copy(update={"approved": False})
                entry.future.set_result(denied)
                await asyncio.shield(self._events.publish(ApprovalResolvedEvent(payload=denied)))
            raise
        return decision, req

    async def wait_for_approval(
        self, request_id: str, timeout_sec: float = 3600.0
    ) -> ApprovalRequest:
        entry = self._entries.get(request_id)
        if entry is None:
            raise HarnessError(
                ErrorCode.NOT_FOUND, f"Approval request not found: {request_id}", HTTP_NOT_FOUND
            )
        if entry.future.done():
            self._entries.pop(request_id, None)
            return entry.future.result()
        agent_id, task_id, entry_gen = (
            entry.request.agent_id,
            entry.request.task_id,
            entry.scope_gen,
        )
        try:
            if self._on_wait_change is not None and entry_gen == self._scope_gen:
                await self._on_wait_change(agent_id, task_id, True)
            async with asyncio.timeout(timeout_sec):
                return await asyncio.shield(entry.future)
        except BaseException:
            if not entry.future.done():
                denied = entry.request.model_copy(update={"approved": False})
                entry.future.set_result(denied)
                await asyncio.shield(self._events.publish(ApprovalResolvedEvent(payload=denied)))
            raise
        finally:
            self._entries.pop(request_id, None)
            still_waiting = any(
                not item.future.done() and item.request.agent_id == agent_id
                for item in self._entries.values()
            )
            if (
                self._on_wait_change is not None
                and entry_gen == self._scope_gen
                and not still_waiting
            ):
                await asyncio.shield(self._on_wait_change(agent_id, task_id, False))

    async def resolve_approval(
        self, request_id: str, decision: ResolveApprovalRequest
    ) -> ApprovalRequest:
        entry = self._entries.get(request_id)
        if entry is None:
            raise HarnessError(
                ErrorCode.NOT_FOUND, f"Approval request not found: {request_id}", HTTP_NOT_FOUND
            )
        if entry.future.done():
            return entry.future.result()
        allow_similar = (
            decision.allow_task_similar and decision.approved and entry.request.task_id is not None
        )
        resolved = entry.request.model_copy(
            update={"approved": decision.approved, "allow_task_similar": allow_similar}
        )
        if allow_similar and entry.request.task_id is not None:
            self._task_allow_cache.add(
                (entry.request.agent_id, entry.request.task_id, entry.request.action_type)
            )
        entry.future.set_result(resolved)
        await self._events.publish(ApprovalResolvedEvent(payload=resolved))
        return resolved

    def list_pending(self) -> list[ApprovalRequest]:
        active = [entry for entry in self._entries.values() if not entry.future.done()]
        active.sort(key=lambda item: item.created_seq)
        return [entry.request for entry in active]

    async def clear_scope(
        self, task_id: str | None = None, agent_id: str | None = None, close: bool = False
    ) -> None:
        if close:
            self._closed = True
        clear_all = close or (task_id is None and agent_id is None)
        if clear_all:
            self._scope_gen += 1
            self._task_allow_cache.clear()
        else:
            self._task_allow_cache = {
                item
                for item in self._task_allow_cache
                if not (
                    (task_id is not None and item[1] == task_id)
                    or (agent_id is not None and item[0] == agent_id)
                )
            }
        to_cancel = [
            entry
            for entry in self._entries.values()
            if not entry.future.done()
            and (
                clear_all
                or (task_id is not None and entry.request.task_id == task_id)
                or (agent_id is not None and entry.request.agent_id == agent_id)
            )
        ]
        for entry in to_cancel:
            denied = entry.request.model_copy(update={"approved": False})
            entry.future.set_result(denied)
            await self._events.publish(ApprovalResolvedEvent(payload=denied))
        if len(self._entries) > MAX_ENTRY_RETENTION:
            self._entries = {k: v for k, v in self._entries.items() if not v.future.done()}
