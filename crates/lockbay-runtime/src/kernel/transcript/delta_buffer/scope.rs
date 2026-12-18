use super::core::{drain_scope, implicit_scope};
use super::{DeltaBuffer, ParsedItem, Segment};
use lockbay_core::TranscriptKind;
use serde_json::json;

pub(super) struct DeltaPatch {
    pub kind: TranscriptKind,
    pub text: String,
    pub context_pct: Option<u8>,
    pub scope: Option<String>,
}

pub(super) fn apply_snapshot(
    buffer: &mut DeltaBuffer,
    patch: DeltaPatch,
    now_ms: u64,
    out: &mut Vec<ParsedItem>,
) {
    let DeltaPatch {
        kind,
        text,
        context_pct,
        scope,
    } = patch;
    if text.is_empty() {
        return;
    }
    let key = scope.unwrap_or_else(|| implicit_scope(kind));
    let emitted = {
        let state = buffer.scope(&key, kind, true);
        state.emitted.clone()
    };
    let pending = drain_scope(buffer, &key);
    let new_pending = if let Some(candidate) = text.strip_prefix(emitted.as_str()) {
        if candidate.starts_with(&pending) || pending.is_empty() {
            candidate.to_owned()
        } else if emitted.is_empty() {
            format!("{pending}{text}")
        } else {
            format!("{pending}{candidate}")
        }
    } else {
        let state = buffer.scope(&key, kind, true);
        state.emitted.clear();
        state.overflowed = false;
        text
    };
    let _ = context_pct;
    if new_pending.is_empty() {
        return;
    }
    buffer.start_pending(now_ms);
    buffer.pending.push(Segment {
        kind,
        scope: key,
        text: new_pending,
    });
    buffer.recompute_bytes();
    if buffer.pending_bytes >= buffer.config.max_bytes {
        super::core::flush_current(buffer, out);
    }
}

fn scope_has_pending(buffer: &DeltaBuffer, key: &str) -> bool {
    buffer.pending.iter().any(|segment| segment.scope == key)
}

fn resolve_complete_scope(
    buffer: &mut DeltaBuffer,
    kind: TranscriptKind,
    text: &str,
    scope: Option<&str>,
) -> Option<(String, Option<String>)> {
    if let Some(key) = scope {
        if let Some(state) = buffer.scopes.get(key)
            && state.last_complete.as_deref() == Some(text)
            && !scope_has_pending(buffer, key)
        {
            return None;
        }
        if buffer.scopes.contains_key(key) {
            return Some((key.to_owned(), Some(key.to_owned())));
        }
        if let Some(found) = find_unconsumed_stream(buffer, kind) {
            return Some((found, Some(key.to_owned())));
        }
        buffer.scope(key, kind, false);
        return Some((key.to_owned(), Some(key.to_owned())));
    }
    let key = implicit_scope(kind);
    if let Some(state) = buffer.scopes.get(&key)
        && state.last_complete.as_deref() == Some(text)
        && !scope_has_pending(buffer, &key)
    {
        return None;
    }
    buffer.scope(&key, kind, false);
    Some((key, None))
}

fn find_unconsumed_stream(buffer: &DeltaBuffer, kind: TranscriptKind) -> Option<String> {
    for key in &buffer.scope_order {
        let state = buffer.scopes.get(key)?;
        if state.streamed && !state.consumed && state.kind == kind {
            return Some(key.clone());
        }
    }
    None
}

pub(super) fn apply_complete(
    buffer: &mut DeltaBuffer,
    patch: DeltaPatch,
    out: &mut Vec<ParsedItem>,
) {
    let DeltaPatch {
        kind,
        text,
        context_pct,
        scope,
    } = patch;
    if text.is_empty() {
        return;
    }
    let Some((key, explicit)) = resolve_complete_scope(buffer, kind, &text, scope.as_deref())
    else {
        return;
    };
    let pending = drain_scope(buffer, &key);
    let (overflowed, emitted) = {
        let state = buffer.scope(&key, kind, false);
        let emitted = std::mem::take(&mut state.emitted);
        let overflowed = state.overflowed;
        state.overflowed = false;
        state.consumed = true;
        state.last_complete = Some(text.clone());
        (overflowed, emitted)
    };
    if let Some(explicit) = explicit
        && explicit != key
    {
        let state = buffer.scope(&explicit, kind, false);
        state.consumed = true;
        state.last_complete = Some(text.clone());
    }
    if overflowed {
        if !pending.is_empty() {
            out.push(ParsedItem::new(
                kind,
                json!({ "text": pending }),
                context_pct,
            ));
        }
        return;
    }
    let matches = text
        .strip_prefix(emitted.as_str())
        .is_some_and(|rest| rest.starts_with(&pending));
    if matches {
        let remainder = text.get(emitted.len()..).unwrap_or_default();
        if !remainder.is_empty() {
            out.push(ParsedItem::new(
                kind,
                json!({ "text": remainder }),
                context_pct,
            ));
        }
    } else if !text.is_empty() {
        out.push(ParsedItem::new(kind, json!({ "text": text }), context_pct));
    }
}
