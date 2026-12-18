use super::super::{Frame, ParsedItem};
use super::scope;
use super::{DeltaBuffer, FlushReason, MAX_EMITTED_BYTES, Segment};
use lockbay_core::TranscriptKind;
use serde_json::json;

pub(super) fn tick(buffer: &mut DeltaBuffer, now_ms: u64) -> Vec<ParsedItem> {
    let mut out = Vec::new();
    let expired = buffer
        .pending_since_ms
        .is_some_and(|since| now_ms.saturating_sub(since) >= buffer.config.window_ms);
    if expired && !buffer.pending.is_empty() {
        flush_all(buffer, FlushReason::TimeWindow, &mut out);
    }
    out
}

pub(super) fn flush(buffer: &mut DeltaBuffer, reason: FlushReason) -> Vec<ParsedItem> {
    let mut out = Vec::new();
    flush_all(buffer, reason, &mut out);
    out
}

pub(super) fn finish(buffer: &mut DeltaBuffer) -> Vec<ParsedItem> {
    let out = flush(buffer, FlushReason::AbnormalExit);
    buffer.scopes.clear();
    buffer.scope_order.clear();
    buffer.claude.next_fallback();
    out
}

pub(super) fn apply(
    buffer: &mut DeltaBuffer,
    frame: Frame,
    now_ms: u64,
    out: &mut Vec<ParsedItem>,
) {
    match frame {
        Frame::Item(item) => {
            flush_all(buffer, FlushReason::BlockEnd, out);
            for state in buffer.scopes.values_mut() {
                state.last_complete = None;
            }
            out.push(item);
        }
        Frame::Delta { kind, text, scope } => {
            if !text.is_empty() {
                buffer.start_pending(now_ms);
            }
            push_delta(buffer, kind, text, scope, out);
        }
        Frame::Snapshot {
            kind,
            text,
            context_pct,
            scope,
        } => scope::apply_snapshot(
            buffer,
            scope::DeltaPatch {
                kind,
                text,
                context_pct,
                scope,
            },
            now_ms,
            out,
        ),
        Frame::Complete {
            kind,
            text,
            context_pct,
            scope,
        } => scope::apply_complete(
            buffer,
            scope::DeltaPatch {
                kind,
                text,
                context_pct,
                scope,
            },
            out,
        ),
        Frame::BlockEnd { block } => {
            flush_block_end(buffer, block, out);
        }
        Frame::Boundary => {
            flush_all(buffer, FlushReason::BlockEnd, out);
            buffer.scopes.clear();
            buffer.scope_order.clear();
        }
        Frame::MessageStart { .. } | Frame::MessageStop | Frame::MessageEnd | Frame::Noop => {}
    }
}

pub(super) fn implicit_scope(kind: TranscriptKind) -> String {
    format!("implicit:{}", kind.as_str())
}

fn push_delta(
    buffer: &mut DeltaBuffer,
    kind: TranscriptKind,
    text: String,
    scope: Option<String>,
    out: &mut Vec<ParsedItem>,
) {
    if text.is_empty() {
        return;
    }
    let key = scope.unwrap_or_else(|| implicit_scope(kind));
    push_delta_key(buffer, kind, text, key, out);
}

pub(super) fn push_delta_key(
    buffer: &mut DeltaBuffer,
    kind: TranscriptKind,
    text: String,
    key: String,
    out: &mut Vec<ParsedItem>,
) {
    buffer.scope(&key, kind, true);
    if !buffer.pending.is_empty()
        && buffer.pending_bytes.saturating_add(text.len()) > buffer.config.max_bytes
    {
        flush_all(buffer, FlushReason::ByteLimit, out);
    }
    let added = text.len();
    if let Some(last) = buffer.pending.last_mut()
        && last.kind == kind
        && last.scope == key
    {
        last.text.push_str(&text);
    } else {
        buffer.pending.push(Segment {
            kind,
            scope: key,
            text,
        });
    }
    buffer.pending_bytes = buffer.pending_bytes.saturating_add(added);
    if buffer.pending_bytes >= buffer.config.max_bytes {
        flush_all(buffer, FlushReason::ByteLimit, out);
    }
}

fn flush_block_end(buffer: &mut DeltaBuffer, block: Option<u64>, out: &mut Vec<ParsedItem>) {
    match block {
        Some(index) => flush_scope(buffer, &format!("cb:{index}"), out),
        None => flush_all(buffer, FlushReason::BlockEnd, out),
    }
}

pub(super) fn flush_scope(buffer: &mut DeltaBuffer, scope: &str, out: &mut Vec<ParsedItem>) {
    let mut rest = Vec::with_capacity(buffer.pending.len());
    for segment in std::mem::take(&mut buffer.pending) {
        if segment.scope == scope {
            emit_flushed(buffer, segment, out);
        } else {
            rest.push(segment);
        }
    }
    buffer.pending = rest;
    buffer.recompute_bytes();
    if let Some(state) = buffer.scopes.get_mut(scope) {
        state.last_complete = None;
    }
}

pub(super) fn flush_scope_prefix(
    buffer: &mut DeltaBuffer,
    scope_prefix: &str,
    out: &mut Vec<ParsedItem>,
) {
    let mut rest = Vec::with_capacity(buffer.pending.len());
    for segment in std::mem::take(&mut buffer.pending) {
        if segment.scope.starts_with(scope_prefix) {
            emit_flushed(buffer, segment, out);
        } else {
            rest.push(segment);
        }
    }
    buffer.pending = rest;
    buffer.recompute_bytes();
    for (key, state) in buffer.scopes.iter_mut() {
        if key.starts_with(scope_prefix) && !state.consumed {
            state.last_complete = None;
        }
    }
}

pub(super) fn drain_scope(buffer: &mut DeltaBuffer, scope: &str) -> String {
    let mut text = String::new();
    let mut rest = Vec::with_capacity(buffer.pending.len());
    for segment in std::mem::take(&mut buffer.pending) {
        if segment.scope == scope {
            text.push_str(&segment.text);
        } else {
            rest.push(segment);
        }
    }
    buffer.pending = rest;
    buffer.recompute_bytes();
    text
}

pub(super) fn flush_current(buffer: &mut DeltaBuffer, out: &mut Vec<ParsedItem>) {
    flush_all(buffer, FlushReason::ByteLimit, out);
}

pub(super) fn flush_all(buffer: &mut DeltaBuffer, _reason: FlushReason, out: &mut Vec<ParsedItem>) {
    let segments = std::mem::take(&mut buffer.pending);
    buffer.pending_bytes = 0;
    buffer.pending_since_ms = None;
    for segment in segments {
        emit_flushed(buffer, segment, out);
    }
}

fn emit_flushed(buffer: &mut DeltaBuffer, segment: Segment, out: &mut Vec<ParsedItem>) {
    let Segment { kind, scope, text } = segment;
    if text.is_empty() {
        return;
    }
    record_emitted(buffer, &scope, kind, &text);
    out.push(ParsedItem::new(kind, json!({ "text": text }), None));
}

fn record_emitted(buffer: &mut DeltaBuffer, scope: &str, kind: TranscriptKind, text: &str) {
    if !matches!(kind, TranscriptKind::Text | TranscriptKind::Thinking) {
        return;
    }
    let state = buffer.scope(scope, kind, true);
    if state.overflowed {
        return;
    }
    if state.emitted.len().saturating_add(text.len()) > MAX_EMITTED_BYTES {
        state.emitted.clear();
        state.overflowed = true;
    } else {
        state.emitted.push_str(text);
    }
}
