"""多终端输出环形缓冲分发中心、分段行级输入拦截与非阻塞审批协调器。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Sequence
from contextlib import suppress

from core.line_guard import InputSegment, LineInputGuard
from core.policy import PolicyProxy, PolicySubject
from core.pty_runner import PtyRunner
from core.pty_stream import (
    MAX_HISTORY_CHARS as MAX_HISTORY_CHARS,
)
from core.pty_stream import SessionBinding as SessionBinding
from core.pty_stream import append_bounded_history
from models.schemas import RiskLevel

LISTENER_TIMEOUT_SEC = 2.0
TerminalListener = Callable[[str], Awaitable[None]]


class TerminalHub:
    def __init__(self, policy: PolicyProxy) -> None:
        self._policy, self._guard = policy, LineInputGuard()
        self._bindings: dict[str, SessionBinding] = {}
        self._runners: dict[str, PtyRunner] = {}
        self._history: dict[str, list[str]] = {}
        self._history_len: dict[str, int] = {}
        self._listeners: dict[str, dict[int, TerminalListener]] = {}
        self._next_id = 0
        self._pending_gates: dict[str, asyncio.Task[None]] = {}
        self._dims: dict[str, tuple[int, int]] = {}
        self._closed_event = asyncio.Event()

    @property
    def closed_event(self) -> asyncio.Event:
        return self._closed_event

    def _clear_slot_history(self, agent_id: str) -> None:
        if agent_id == "*":
            self._history.clear()
            self._history_len.clear()
            return
        self._history.pop(agent_id, None)
        self._history_len.pop(agent_id, None)

    def bind_session(
        self,
        binding: SessionBinding,
        runner: PtyRunner | None,
        expected_runner: PtyRunner | None = None,
    ) -> tuple[int, int] | None:
        agent_id = binding.agent_id
        if (
            runner is None
            and expected_runner is not None
            and self._runners.get(agent_id) is not expected_runner
        ):
            return None
        if agent_id == "*" and runner is None:
            self._reset_all_sessions(binding.clear_history, binding.close_hub)
            return None
        pending_task = self._pending_gates.pop(agent_id, None)
        if pending_task is not None and not pending_task.done():
            pending_task.cancel()
        self._guard.reset(agent_id)
        if binding.clear_history:
            self._clear_slot_history(agent_id)
        if runner is None:
            self._bindings.pop(agent_id, None)
            self._runners.pop(agent_id, None)
            return None
        self._bindings[agent_id] = binding
        self._runners[agent_id] = runner
        return self._dims.get(agent_id)

    def _reset_all_sessions(self, clear_history: bool, close_hub: bool = False) -> None:
        for task in list(self._pending_gates.values()):
            if not task.done():
                task.cancel()
        for store in (self._pending_gates, self._bindings, self._runners, self._dims):
            store.clear()
        for aid in list(self._history.keys()):
            self._guard.reset(aid)
        if clear_history:
            self._clear_slot_history("*")
        if close_hub:
            self._closed_event.set()
            self._listeners.clear()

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
        append_bounded_history(self._history, self._history_len, agent_id, chunk)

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

    async def _evaluate_and_forward_segment(
        self, binding: SessionBinding, runner: PtyRunner, seg: InputSegment
    ) -> bool:
        agent_id = binding.agent_id
        if seg.passthrough:
            await runner.write(seg.passthrough)
        if seg.submitted_command is None:
            if seg.send_enter:
                await runner.write("\r")
            return True
        cwd = binding.worktree_root or binding.workspace_root
        subject = PolicySubject(
            agent_id=agent_id,
            task_id=binding.task_id,
            workspace_root=binding.workspace_root,
            worktree_root=binding.worktree_root,
        )
        decision, req = await self._policy.evaluate(subject, seg.submitted_command, cwd)
        if decision.risk_level == RiskLevel.SAFE:
            await runner.write("\r")
            return True
        if decision.risk_level == RiskLevel.BLOCKED or req is None:
            await self.publish_output(agent_id, f"\r\n[Policy BLOCKED] {decision.reason}\r\n")
            await runner.write("\x03")
            return False
        await self.publish_output(
            agent_id,
            f"\r\n[Policy PAUSED] Awaiting approval ({req.request_id}): {req.reason}\r\n",
        )
        resolved = await self._policy.wait_for_approval(req.request_id)
        if resolved.approved:
            await self.publish_output(agent_id, "\r\n[Policy APPROVED] Executing command.\r\n")
            await runner.write("\r")
            return True
        await self.publish_output(agent_id, "\r\n[Policy DENIED] Command cancelled.\r\n")
        await runner.write("\x03")
        return False

    async def _run_segments_task(
        self,
        binding: SessionBinding,
        runner: PtyRunner,
        segments: Sequence[InputSegment],
        previous: asyncio.Task[None] | None,
    ) -> None:
        agent_id = binding.agent_id
        try:
            if previous is not None and not previous.done():
                with suppress(asyncio.CancelledError):
                    await previous
            for seg in segments:
                if not await self._evaluate_and_forward_segment(binding, runner, seg):
                    break
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            with suppress(Exception):
                await self.publish_output(agent_id, f"\r\n[Policy ERROR] {exc}\r\n")
                await runner.write("\x03")
        finally:
            if self._pending_gates.get(agent_id) is asyncio.current_task():
                self._pending_gates.pop(agent_id, None)
                self._guard.set_frozen(agent_id, False)

    async def _forward_plain_segments(
        self, agent_id: str, runner: PtyRunner, segments: Sequence[InputSegment], cancel: bool
    ) -> None:
        if cancel:
            pending = self._pending_gates.get(agent_id)
            if pending is not None and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
        for seg in segments:
            if seg.passthrough:
                await runner.write(seg.passthrough)
            if not cancel and seg.send_enter:
                await runner.write("\r")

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
        has_cancel = any(seg.cancel_gate for seg in intercepted.segments)
        if has_cancel or all(seg.submitted_command is None for seg in intercepted.segments):
            await self._forward_plain_segments(agent_id, runner, intercepted.segments, has_cancel)
            return
        self._guard.set_frozen(agent_id, True)
        prev = self._pending_gates.get(agent_id)
        task = asyncio.create_task(
            self._run_segments_task(binding, runner, intercepted.segments, prev)
        )
        self._pending_gates[agent_id] = task

    async def resize(self, agent_id: str, cols: int, rows: int) -> None:
        self._dims[agent_id] = (rows, cols)
        runner = self._runners.get(agent_id)
        if runner is not None:
            await runner.resize(cols, rows)
