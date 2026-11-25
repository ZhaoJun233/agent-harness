"""多终端输出环形缓冲分发中心、自适应行级输入拦截与审批等待冻结协调器。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.line_guard import LineInputGuard
from core.policy import PolicyProxy, PolicySubject
from core.pty_runner import PtyRunner
from models.schemas import RiskLevel

MAX_HISTORY_CHARS = 131_072
LISTENER_TIMEOUT_SEC = 2.0
TerminalListener = Callable[[str], Awaitable[None]]


class SessionBinding(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    agent_id: str
    workspace_root: Path
    worktree_root: Path | None = None
    task_id: str | None = None
    interactive_guard: bool = False


class TerminalHub:
    def __init__(self, policy: PolicyProxy) -> None:
        self._policy = policy
        self._guard = LineInputGuard()
        self._bindings: dict[str, SessionBinding] = {}
        self._runners: dict[str, PtyRunner] = {}
        self._history: dict[str, list[str]] = {}
        self._history_len: dict[str, int] = {}
        self._listeners: dict[str, dict[int, TerminalListener]] = {}
        self._next_id = 0
        self._pending_gates: dict[str, asyncio.Task[None]] = {}

    def bind_session(self, binding: SessionBinding, runner: PtyRunner | None) -> None:
        agent_id = binding.agent_id
        pending_task = self._pending_gates.pop(agent_id, None)
        if pending_task is not None and not pending_task.done():
            pending_task.cancel()
        self._guard.reset(agent_id)
        if runner is None:
            self._bindings.pop(agent_id, None)
            self._runners.pop(agent_id, None)
            return
        self._bindings[agent_id] = binding
        self._runners[agent_id] = runner

    def subscribe(
        self, agent_id: str, listener: TerminalListener
    ) -> tuple[str, Callable[[], None]]:
        sub_id = self._next_id
        self._next_id += 1
        bucket = self._listeners.setdefault(agent_id, {})
        bucket[sub_id] = listener
        snapshot = "".join(self._history.get(agent_id, ()))

        def _unsubscribe() -> None:
            slot_bucket = self._listeners.get(agent_id)
            if slot_bucket is not None:
                slot_bucket.pop(sub_id, None)

        return snapshot, _unsubscribe

    def _append_history(self, agent_id: str, chunk: str) -> None:
        if not chunk:
            return
        buf = self._history.setdefault(agent_id, [])
        buf.append(chunk)
        total = self._history_len.get(agent_id, 0) + len(chunk)
        while total > MAX_HISTORY_CHARS and len(buf) > 1:
            removed = buf.pop(0)
            total -= len(removed)
        self._history_len[agent_id] = total

    async def _deliver_one(
        self, agent_id: str, sub_id: int, listener: TerminalListener, chunk: str
    ) -> int | None:
        if sub_id not in self._listeners.get(agent_id, {}):
            return None
        try:
            async with asyncio.timeout(LISTENER_TIMEOUT_SEC):
                await listener(chunk)
        except asyncio.CancelledError:
            task = asyncio.current_task()
            if task is not None and task.cancelling() > 0:
                raise
            return sub_id
        except Exception:
            return sub_id
        return None

    async def publish_output(self, agent_id: str, chunk: str) -> None:
        if not chunk:
            return
        self._append_history(agent_id, chunk)
        self._guard.observe_output(agent_id, chunk)
        listeners = list(self._listeners.get(agent_id, {}).items())
        if not listeners:
            return
        stale = await asyncio.gather(
            *(self._deliver_one(agent_id, sub_id, fn, chunk) for sub_id, fn in listeners)
        )
        bucket = self._listeners.get(agent_id)
        if bucket is None:
            return
        for sub_id in stale:
            if sub_id is not None:
                bucket.pop(sub_id, None)

    async def _run_guarded_command(
        self, binding: SessionBinding, runner: PtyRunner, command: str
    ) -> None:
        agent_id = binding.agent_id
        cwd = binding.worktree_root or binding.workspace_root
        subject = PolicySubject(
            agent_id=agent_id,
            task_id=binding.task_id,
            workspace_root=binding.workspace_root,
            worktree_root=binding.worktree_root,
        )
        decision, req = await self._policy.evaluate(subject, command, cwd)
        if decision.risk_level == RiskLevel.SAFE:
            await runner.write("\r")
            return
        if decision.risk_level == RiskLevel.BLOCKED or req is None:
            await self.publish_output(agent_id, f"\r\n[Policy BLOCKED] {decision.reason}\r\n")
            await runner.write("\x03")
            return
        self._guard.set_frozen(agent_id, True)
        await self.publish_output(
            agent_id, f"\r\n[Policy PAUSED] Awaiting approval ({req.request_id}): {req.reason}\r\n"
        )
        try:
            resolved = await self._policy.wait_for_approval(req.request_id)
        finally:
            self._guard.set_frozen(agent_id, False)
        if resolved.approved:
            await self.publish_output(agent_id, "\r\n[Policy APPROVED] Executing command.\r\n")
            await runner.write("\r")
        else:
            await self.publish_output(agent_id, "\r\n[Policy DENIED] Command cancelled.\r\n")
            await runner.write("\x03")

    async def send_input(self, agent_id: str, data: str) -> None:
        runner = self._runners.get(agent_id)
        binding = self._bindings.get(agent_id)
        if runner is None or not runner.is_running or not data:
            return
        if binding is None or not binding.interactive_guard:
            await runner.write(data)
            return
        intercepted = self._guard.intercept_input(agent_id, data)
        if intercepted.blocked_while_frozen:
            return
        if intercepted.passthrough:
            await runner.write(intercepted.passthrough)
        if "\x03" in intercepted.passthrough:
            pending = self._pending_gates.get(agent_id)
            if pending is not None and not pending.done():
                pending.cancel()
        for cmd in intercepted.submitted_commands:
            task = asyncio.create_task(self._run_guarded_command(binding, runner, cmd))
            self._pending_gates[agent_id] = task
            await task

    async def resize(self, agent_id: str, cols: int, rows: int) -> None:
        runner = self._runners.get(agent_id)
        if runner is not None:
            await runner.resize(cols, rows)
