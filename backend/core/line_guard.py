"""交互式终端行缓冲跟踪、CSI/OSC/光标同步、回显对齐与审批冻结期守卫。"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict

from core.compressor import strip_ansi

BACKSPACE_CHARS = frozenset({"\x7f", "\b"})
ENTER_CHARS = frozenset({"\r", "\n"})
ESCAPE_START = "\x1b"
MAX_ECHO_TAIL = 512
MAX_ESC_BUF = 64
PROMPT_MARKERS = ("> ", "$ ", "# ")
CSI_PARAM_MAX = 0x3F
CSI_FINAL_MIN = 0x40
CSI_FINAL_MAX = 0x7E
CTRL_CHAR_LIMIT = 0x20
TAINT_CTRL_CHARS = frozenset({"\t", "\x12", "\x19", "\x10", "\x0e", "\x02", "\x06", "\x04"})
PASTE_CSI_SEQS = frozenset({"\x1b[200~", "\x1b[201~"})


class InputSegment(BaseModel):
    model_config = ConfigDict(frozen=True)

    passthrough: str = ""
    submitted_command: str | None = None
    send_enter: bool = False
    cancel_gate: bool = False


class InterceptResult(BaseModel):
    model_config = ConfigDict(frozen=True)

    segments: tuple[InputSegment, ...] = ()
    blocked_while_frozen: bool = False

    @property
    def passthrough(self) -> str:
        return "".join(seg.passthrough for seg in self.segments)

    @property
    def submitted_commands(self) -> tuple[str, ...]:
        return tuple(seg.submitted_command for seg in self.segments if seg.submitted_command)


class _SlotBuffer:
    def __init__(self) -> None:
        self.line_chars: list[str] = []
        self.cursor = 0
        self.tainted = False
        self.frozen = False
        self.echo_tail = ""
        self.esc_buf = ""
        self.esc_mode = ""
        self.osc_shadow: list[str] = []


def _strip_prompt_prefix(last_line: str, raw_cmd: str) -> str:
    if raw_cmd and last_line.startswith(raw_cmd):
        return last_line
    positions = [
        (last_line.find(marker), marker) for marker in PROMPT_MARKERS if marker in last_line
    ]
    if not positions:
        return last_line
    idx, marker = min(positions, key=lambda item: item[0])
    return last_line[idx + len(marker) :].strip()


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
        state = self._slot(agent_id)
        cleaned = strip_ansi(chunk)
        if cleaned:
            state.echo_tail = (state.echo_tail + cleaned)[-MAX_ECHO_TAIL:]

    def _reset_line(self, state: _SlotBuffer) -> None:
        state.line_chars.clear()
        state.cursor = 0
        state.tainted = False
        state.osc_shadow.clear()

    def _abort_escape(self, state: _SlotBuffer) -> None:
        if state.esc_mode == "osc":
            for ch in state.esc_buf[2:]:
                if ch.isprintable():
                    state.line_chars.insert(state.cursor, ch)
                    state.cursor += 1
        state.esc_mode = ""
        state.esc_buf = ""

    def _handle_csi_sequence(self, state: _SlotBuffer, seq: str) -> None:
        if seq == "\x1b[D":
            state.cursor = max(0, state.cursor - 1)
        elif seq == "\x1b[C":
            state.cursor = min(len(state.line_chars), state.cursor + 1)
        elif seq in {"\x1b[H", "\x1b[1~"}:
            state.cursor = 0
        elif seq in {"\x1b[F", "\x1b[4~"}:
            state.cursor = len(state.line_chars)
        elif seq == "\x1b[3~" and state.cursor < len(state.line_chars):
            state.line_chars.pop(state.cursor)
        elif seq not in PASTE_CSI_SEQS:
            state.tainted = True

    def _record_osc_payload(self, state: _SlotBuffer, ch: str) -> None:
        payload = state.esc_buf[2 : (-1 if ch == "\x07" else -2)]
        clean = "".join(item for item in payload if item.isprintable()).strip()
        if clean:
            state.osc_shadow.append(clean)
            if len(clean) > 1 and not clean[0].isdigit():
                state.osc_shadow.append(clean[1:].strip())
        state.esc_mode = state.esc_buf = ""

    def _advance_escape(self, state: _SlotBuffer, ch: str) -> bool:
        state.esc_buf += ch
        if state.esc_mode == "start":
            mode_map = {"[": "csi", "]": "osc", "O": "ss3"}
            state.esc_mode = mode_map.get(ch, "")
            if not state.esc_mode or state.esc_mode == "osc":
                state.tainted = True
            if not state.esc_mode:
                state.esc_buf = ""
            return True
        if state.esc_mode == "csi":
            code = ord(ch)
            if CTRL_CHAR_LIMIT <= code <= CSI_PARAM_MAX:
                return True
            if CSI_FINAL_MIN <= code <= CSI_FINAL_MAX:
                self._handle_csi_sequence(state, state.esc_buf)
            state.esc_mode = state.esc_buf = ""
        elif state.esc_mode == "osc" and (ch == "\x07" or state.esc_buf.endswith("\x1b\\")):
            self._record_osc_payload(state, ch)
        elif state.esc_mode == "ss3":
            state.tainted = True
            state.esc_mode = state.esc_buf = ""
        return True

    def _delete_prev_word(self, state: _SlotBuffer) -> None:
        while state.cursor > 0 and state.line_chars[state.cursor - 1].isspace():
            state.cursor -= 1
            state.line_chars.pop(state.cursor)
        while state.cursor > 0 and not state.line_chars[state.cursor - 1].isspace():
            state.cursor -= 1
            state.line_chars.pop(state.cursor)

    def _apply_control_char(self, state: _SlotBuffer, ch: str) -> None:
        if ch in {"\x03", "\x15"}:
            self._reset_line(state)
        elif ch == "\x01":
            state.cursor = 0
        elif ch == "\x05":
            state.cursor = len(state.line_chars)
        elif ch == "\x0b":
            del state.line_chars[state.cursor :]
        elif ch in TAINT_CTRL_CHARS:
            state.tainted = True
        elif ch == "\x17":
            self._delete_prev_word(state)
        elif ch in BACKSPACE_CHARS and state.cursor > 0:
            state.cursor -= 1
            state.line_chars.pop(state.cursor)

    def _extract_command_on_enter(self, state: _SlotBuffer) -> str | None:
        raw_cmd = "".join(state.line_chars).strip()
        if state.tainted and state.echo_tail:
            echo_cmd = _strip_prompt_prefix(state.echo_tail.splitlines()[-1].strip(), raw_cmd)
            if raw_cmd and echo_cmd and raw_cmd not in echo_cmd:
                raw_cmd = f"{raw_cmd} ; {echo_cmd}"
            elif echo_cmd:
                raw_cmd = echo_cmd
        if state.osc_shadow:
            shadow = " ; ".join(item for item in state.osc_shadow if item)
            raw_cmd = f"{raw_cmd} ; {shadow}" if raw_cmd else shadow
        self._reset_line(state)
        return raw_cmd or None

    def _consume_char(
        self, state: _SlotBuffer, ch: str, pass_chars: list[str], segments: list[InputSegment]
    ) -> None:
        if state.esc_mode:
            is_osc_term = state.esc_mode == "osc" and ch in {"\x07", ESCAPE_START}
            if (ord(ch) < CTRL_CHAR_LIMIT and not is_osc_term) or len(state.esc_buf) >= MAX_ESC_BUF:
                self._abort_escape(state)
            else:
                self._advance_escape(state, ch)
                pass_chars.append(ch)
                return
        if ch == ESCAPE_START:
            state.esc_mode, state.esc_buf = "start", ch
            pass_chars.append(ch)
            return
        if ch in ENTER_CHARS:
            cmd = self._extract_command_on_enter(state)
            seg = InputSegment(
                passthrough="".join(pass_chars), submitted_command=cmd, send_enter=True
            )
            segments.append(seg)
            pass_chars.clear()
            return
        if ch.isprintable():
            state.line_chars.insert(state.cursor, ch)
            state.cursor += 1
        else:
            self._apply_control_char(state, ch)
        pass_chars.append(ch)

    def intercept_input(self, agent_id: str, data: str) -> InterceptResult:
        state = self._slot(agent_id)
        if state.frozen:
            if "\x03" in data:
                self._reset_line(state)
                return InterceptResult(
                    segments=(InputSegment(passthrough="\x03", cancel_gate=True),),
                    blocked_while_frozen=False,
                )
            return InterceptResult(blocked_while_frozen=True)
        pass_chars: list[str] = []
        segments: list[InputSegment] = []
        idx = 0
        while idx < len(data):
            ch = data[idx]
            if ch == "\r" and idx + 1 < len(data) and data[idx + 1] == "\n":
                self._consume_char(state, "\r", pass_chars, segments)
                idx += 2
                continue
            self._consume_char(state, ch, pass_chars, segments)
            idx += 1
        if pass_chars:
            has_cancel = "\x03" in pass_chars
            segments.append(InputSegment(passthrough="".join(pass_chars), cancel_gate=has_cancel))
        return InterceptResult(segments=tuple(segments), blocked_while_frozen=False)

    def set_frozen(self, agent_id: str, frozen: bool) -> None:
        self._slot(agent_id).frozen = frozen

    def reset(self, agent_id: str) -> None:
        self._slots.pop(agent_id, None)
