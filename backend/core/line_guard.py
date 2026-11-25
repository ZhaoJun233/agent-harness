"""交互式终端行缓冲跟踪、退格/中断重置与审批冻结期输入守卫。"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict

BACKSPACE_CHARS = frozenset({"\x7f", "\b"})
CANCEL_LINE_CHARS = frozenset({"\x03", "\x15"})
ENTER_CHARS = frozenset({"\r", "\n"})
ESCAPE_START = "\x1b"


class InterceptResult(BaseModel):
    model_config = ConfigDict(frozen=True)

    passthrough: str = ""
    submitted_commands: tuple[str, ...] = ()
    blocked_while_frozen: bool = False


class _SlotBuffer:
    def __init__(self) -> None:
        self.line_chars: list[str] = []
        self.in_escape = False
        self.frozen = False


class LineInputGuard:
    def __init__(self) -> None:
        self._slots: dict[str, _SlotBuffer] = {}

    def _slot(self, agent_id: str) -> _SlotBuffer:
        state = self._slots.get(agent_id)
        if state is None:
            state = _SlotBuffer()
            self._slots[agent_id] = state
        return state

    def observe_output(self, agent_id: str, chunk: str) -> None:
        _ = (agent_id, chunk)

    def _process_special_char(self, state: _SlotBuffer, ch: str, submitted: list[str]) -> bool:
        if ch in CANCEL_LINE_CHARS:
            state.line_chars.clear()
        elif ch in BACKSPACE_CHARS:
            if state.line_chars:
                state.line_chars.pop()
        elif ch in ENTER_CHARS:
            cmd = "".join(state.line_chars).strip()
            state.line_chars.clear()
            if cmd:
                submitted.append(cmd)
            return False
        elif ch.isprintable():
            state.line_chars.append(ch)
        return True

    def _process_char(self, state: _SlotBuffer, ch: str, submitted: list[str]) -> bool:
        if state.in_escape:
            state.in_escape = not (ch.isalpha() or ch == "~")
            return True
        if ch == ESCAPE_START:
            state.in_escape = True
            return True
        return self._process_special_char(state, ch, submitted)

    def intercept_input(self, agent_id: str, data: str) -> InterceptResult:
        state = self._slot(agent_id)
        if state.frozen:
            if "\x03" in data:
                state.line_chars.clear()
                return InterceptResult(passthrough="\x03", blocked_while_frozen=False)
            return InterceptResult(passthrough="", blocked_while_frozen=True)
        pass_chars: list[str] = []
        submitted: list[str] = []
        idx = 0
        while idx < len(data):
            ch = data[idx]
            if ch == "\r" and idx + 1 < len(data) and data[idx + 1] == "\n":
                self._process_char(state, "\r", submitted)
                idx += 2
                continue
            if self._process_char(state, ch, submitted):
                pass_chars.append(ch)
            idx += 1
        return InterceptResult(
            passthrough="".join(pass_chars),
            submitted_commands=tuple(submitted),
            blocked_while_frozen=False,
        )

    def set_frozen(self, agent_id: str, frozen: bool) -> None:
        self._slot(agent_id).frozen = frozen

    def reset(self, agent_id: str) -> None:
        self._slots.pop(agent_id, None)
