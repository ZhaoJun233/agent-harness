use super::super::{Frame, ParsedItem};
use super::core::{flush_all, flush_scope_prefix, push_delta_key};
use super::{DeltaBuffer, FlushReason, scope};
use lockbay_core::TranscriptKind;

/// Claude 流式消息与块身份：跨消息切换前缀键，避免复用 index 时误判为已消费块。
pub(super) struct ClaudeState {
    base: String,
    generation: u64,
    implicit_block: u64,
}

impl ClaudeState {
    pub(super) fn new() -> Self {
        let mut state = Self {
            base: String::new(),
            generation: 0,
            implicit_block: 1,
        };
        state.next_fallback();
        state
    }

    pub(super) fn next_fallback(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.base = format!("#{}", self.generation);
        self.implicit_block = 1;
    }

    pub(super) fn set_message(&mut self, id: Option<&str>) {
        match id.filter(|value| !value.is_empty()) {
            Some(id) => self.base = format!("msg:{id}"),
            None => self.next_fallback(),
        }
        self.implicit_block = 1;
    }

    pub(super) fn reset_block(&mut self) {
        self.implicit_block = 1;
    }

    pub(super) fn advance_implicit_block(&mut self) {
        self.implicit_block = self.implicit_block.wrapping_add(1);
    }

    fn delta_key(&self, kind: TranscriptKind, scope: Option<&str>) -> String {
        match scope.and_then(|raw| raw.strip_prefix("cb:")) {
            Some(index) => format!("{}:b:{index}:{}", self.base, kind.as_str()),
            None => format!("{}:ib:{}:{}", self.base, self.implicit_block, kind.as_str()),
        }
    }

    fn block_prefix(&self, index: u64) -> String {
        format!("{}:b:{index}:", self.base)
    }

    fn complete_key(&self, kind: TranscriptKind, raw: &str) -> String {
        if let Some(rest) = raw.strip_prefix("cm:")
            && let Some((msg_id, block)) = rest.rsplit_once(":b:")
        {
            let base = if msg_id.is_empty() {
                self.base.clone()
            } else {
                format!("msg:{msg_id}")
            };
            return format!("{base}:b:{block}:{}", kind.as_str());
        }
        format!("{}:{raw}:{}", self.base, kind.as_str())
    }
}

pub(super) fn apply(
    buffer: &mut DeltaBuffer,
    frame: Frame,
    now_ms: u64,
    out: &mut Vec<ParsedItem>,
) {
    match frame {
        Frame::MessageStart { id } => {
            flush_all(buffer, FlushReason::BlockEnd, out);
            buffer.claude.set_message(id.as_deref());
        }
        Frame::MessageStop => {
            flush_all(buffer, FlushReason::BlockEnd, out);
            buffer.claude.reset_block();
        }
        Frame::MessageEnd => {
            flush_all(buffer, FlushReason::BlockEnd, out);
            buffer.claude.next_fallback();
        }
        Frame::Delta { kind, text, scope } => {
            if text.is_empty() {
                return;
            }
            let key = buffer.claude.delta_key(kind, scope.as_deref());
            if buffer.scopes.get(&key).is_some_and(|state| state.consumed) {
                return;
            }
            buffer.start_pending(now_ms);
            push_delta_key(buffer, kind, text, key, out);
        }
        Frame::Complete {
            kind,
            text,
            context_pct,
            scope,
        } => {
            let key = scope
                .as_deref()
                .map(|raw| buffer.claude.complete_key(kind, raw));
            scope::apply_complete(
                buffer,
                scope::DeltaPatch {
                    kind,
                    text,
                    context_pct,
                    scope: key,
                },
                out,
            );
        }
        Frame::Snapshot {
            kind,
            text,
            context_pct,
            scope,
        } => {
            let key = scope
                .as_deref()
                .map(|raw| buffer.claude.complete_key(kind, raw));
            scope::apply_snapshot(
                buffer,
                scope::DeltaPatch {
                    kind,
                    text,
                    context_pct,
                    scope: key,
                },
                now_ms,
                out,
            );
        }
        Frame::BlockEnd { block } => match block {
            Some(index) => {
                let prefix = buffer.claude.block_prefix(index);
                flush_scope_prefix(buffer, &prefix, out);
            }
            None => {
                flush_all(buffer, FlushReason::BlockEnd, out);
                buffer.claude.advance_implicit_block();
            }
        },
        Frame::Item(item) => {
            flush_all(buffer, FlushReason::BlockEnd, out);
            for state in buffer.scopes.values_mut() {
                state.last_complete = None;
            }
            out.push(item);
        }
        Frame::Boundary => {
            flush_all(buffer, FlushReason::BlockEnd, out);
            buffer.scopes.clear();
            buffer.scope_order.clear();
            buffer.claude.next_fallback();
        }
        Frame::Noop => {}
    }
}
