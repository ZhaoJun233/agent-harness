use super::{
    schema::{GLOBAL_SAFE, event_type_allowed, is_secretish_key, kind_allows, safe_key, token_key},
    text::redact_text,
};
use lockbay_core::TranscriptKind;
use serde_json::{Map, Value, json};

fn sanitize_nested(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(&text)),
        Value::Array(items) => Value::Array(items.into_iter().map(sanitize_nested).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, item) in map {
                if !safe_key(&key) || is_secretish_key(&key) {
                    continue;
                }
                if token_key(&key) {
                    if item.is_number() {
                        out.insert(key, item);
                    }
                    continue;
                }
                out.insert(key, sanitize_nested(item));
            }
            Value::Object(out)
        }
        other => other,
    }
}

fn project_by_kind(kind: TranscriptKind, map: Map<String, Value>) -> Value {
    let mut out = Map::new();
    for (key, item) in map {
        if !kind_allows(kind, &key) {
            continue;
        }
        if token_key(&key) {
            if item.is_number() {
                out.insert(key, item);
            }
            continue;
        }
        if key == "raw" && !item.is_boolean() {
            continue;
        }
        if matches!(key.as_str(), "text" | "thinking") && !item.is_string() && !item.is_null() {
            continue;
        }
        out.insert(key, sanitize_nested(item));
    }
    Value::Object(out)
}

fn project_delta_object(delta: &Value) -> Option<Value> {
    let map = delta.as_object()?;
    let dtype = map.get("type").and_then(Value::as_str)?;
    let field = match dtype {
        "text_delta" => "text",
        "thinking_delta" => "thinking",
        _ => return None,
    };
    let text = map.get(field).and_then(Value::as_str)?;
    let mut out = Map::new();
    out.insert("type".to_owned(), Value::String(dtype.to_owned()));
    out.insert(field.to_owned(), Value::String(redact_text(text)));
    Some(Value::Object(out))
}

fn insert_index(out: &mut Map<String, Value>, map: &Map<String, Value>) {
    if let Some(index) = map.get("index").filter(|value| value.is_u64()) {
        out.insert("index".to_owned(), index.clone());
    }
}

fn project_stream_event(inner: &Value) -> Option<Map<String, Value>> {
    let map = inner.as_object()?;
    let inner_type = map.get("type").and_then(Value::as_str)?;
    let mut out = Map::new();
    match inner_type {
        "content_block_delta" => {
            out.insert("type".to_owned(), Value::String(inner_type.to_owned()));
            insert_index(&mut out, map);
            let delta = project_delta_object(map.get("delta")?)?;
            out.insert("delta".to_owned(), delta);
        }
        "content_block_stop" => {
            out.insert("type".to_owned(), Value::String(inner_type.to_owned()));
            insert_index(&mut out, map);
        }
        "message_start" => {
            out.insert("type".to_owned(), Value::String(inner_type.to_owned()));
            insert_index(&mut out, map);
            for key in ["context_pct", "context_usage_pct"] {
                if let Some(value) = map.get(key).filter(|value| value.is_u64()) {
                    out.insert(key.to_owned(), value.clone());
                }
            }
            if let Some(id) = map
                .get("message")
                .and_then(|message| message.get("id"))
                .and_then(Value::as_str)
            {
                out.insert("message".to_owned(), json!({ "id": redact_text(id) }));
            }
        }
        "content_block_start" | "message_delta" | "message_stop" => {
            out.insert("type".to_owned(), Value::String(inner_type.to_owned()));
            insert_index(&mut out, map);
            for key in ["context_pct", "context_usage_pct"] {
                if let Some(value) = map.get(key).filter(|value| value.is_u64()) {
                    out.insert(key.to_owned(), value.clone());
                }
            }
        }
        _ => return None,
    }
    Some(out)
}

/// Project one stdout JSON line with a strict top-level event/field whitelist.
fn project_stdout_json(value: &Value) -> Option<String> {
    let map = value.as_object()?;
    let ev_type = map
        .get("type")
        .and_then(Value::as_str)
        .or_else(|| map.get("event").and_then(Value::as_str))?;
    if !event_type_allowed(ev_type) {
        return None;
    }
    if ev_type == "stream_event" {
        let inner = project_stream_event(map.get("event")?)?;
        let mut out = Map::new();
        out.insert("type".to_owned(), Value::String("stream_event".to_owned()));
        out.insert("event".to_owned(), Value::Object(inner));
        for key in ["context_pct", "context_usage_pct"] {
            if let Some(value) = map.get(key).filter(|value| value.is_u64()) {
                out.insert(key.to_owned(), value.clone());
            }
        }
        return Some(Value::Object(out).to_string());
    }
    let mut out = Map::new();
    for (key, item) in map {
        if key == "delta" && ev_type == "content_block_delta" {
            if let Some(delta) = project_delta_object(item) {
                out.insert(key.clone(), delta);
            }
            continue;
        }
        if key == "delta" && ev_type == "message" && item.is_boolean() {
            out.insert(key.clone(), item.clone());
            continue;
        }
        if !GLOBAL_SAFE.contains(&key.as_str()) || is_secretish_key(key) {
            continue;
        }
        if token_key(key) {
            if item.is_number() {
                out.insert(key.clone(), item.clone());
            }
            continue;
        }
        if key == "raw" && !item.is_boolean() {
            continue;
        }
        if matches!(key.as_str(), "text" | "thinking") && !item.is_string() {
            continue;
        }
        if key == "message" && !item.is_object() {
            continue;
        }
        if key == "index" && !item.is_u64() {
            continue;
        }
        out.insert(key.clone(), sanitize_nested(item.clone()));
    }
    if ev_type == "content_block_delta" && !out.contains_key("delta") {
        return None;
    }
    Some(Value::Object(out).to_string())
}

/// Redact raw stdout lines; JSON lines use strict per-event DTO projection, unknown JSON events drop.
pub(crate) fn project_stdout_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for segment in text.split_inclusive('\n') {
        let (line, newline) = match segment.strip_suffix('\n') {
            Some(line) => (line, "\n"),
            None => (segment, ""),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push_str(newline);
            continue;
        }
        if trimmed.starts_with('{') {
            match serde_json::from_str::<Value>(trimmed) {
                Ok(value) => {
                    if let Some(projected) = project_stdout_json(&value) {
                        out.push_str(&projected);
                        out.push_str(newline);
                    }
                }
                Err(_) => {
                    out.push_str(&redact_text(line));
                    out.push_str(newline);
                }
            }
            continue;
        }
        out.push_str(&redact_text(line));
        out.push_str(newline);
    }
    out
}

/// Whitelist-project and redact transcript payload JSON before persistence or broadcast.
pub(crate) fn project_payload_json(kind: TranscriptKind, raw: &str) -> String {
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => project_by_kind(kind, map).to_string(),
        Ok(Value::String(text)) => json!({ "text": redact_text(&text) }).to_string(),
        Ok(other) => json!({ "text": redact_text(&other.to_string()) }).to_string(),
        Err(_) => json!({ "text": redact_text(raw) }).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stdout_line_projection_drops_secret_fields_and_preserves_protocol_shape() {
        let line = r#"{"type":"assistant","secret_field":"leak","message":{"content":[{"type":"text","text":"Bearer s3"}]}}"#;
        let out = project_stdout_lines(line);
        assert!(!out.contains("secret_field"));
        assert!(!out.contains("leak"));
        assert!(!out.contains("s3"));
        assert!(out.contains("\"message\""));
        assert!(out.contains("\"text\""));
        let clean = redact_text("\x1b[31mplain\x1b[0m");
        assert_eq!(project_stdout_lines(&clean), "plain");
        let usage = project_stdout_lines(r#"{"type":"usage","tokens":250}"#);
        assert!(usage.contains("\"tokens\":250"), "{usage}");
        assert!(usage.contains("\"type\":\"usage\""), "{usage}");
        let gemini = project_stdout_lines(
            r#"{"type":"message","role":"model","content":"Hi","delta":true}"#,
        );
        assert!(gemini.contains("\"delta\":true"), "{gemini}");
        assert_eq!(
            project_stdout_lines(r#"{"type":"unknown.event","body":"FALLBACK_A"}"#),
            ""
        );
    }

    #[test]
    fn payload_projection_drops_unknown_and_secret_fields_but_keeps_known_metadata() {
        let raw = r#"{"text":"hi Bearer secret","secret_field":"leak","ping_args":{"n":7,"api_key":"x"},"raw":true}"#;
        let projected = project_payload_json(TranscriptKind::Status, raw);
        assert!(!projected.contains("secret_field"));
        assert!(!projected.contains("leak"));
        assert!(!projected.contains("api_key"));
        assert!(!projected.contains("Bearer secret"));
        assert!(projected.contains("[REDACTED]"));
        assert!(projected.contains("\"n\":7"));
        assert!(projected.contains("\"raw\":true"));
        let invalid = project_payload_json(TranscriptKind::Text, "lbp_fallback");
        assert!(!invalid.contains("lbp_fallback"));
        assert!(invalid.contains("[REDACTED]"));
    }

    #[test]
    fn payload_projection_keeps_diff_contract_and_drops_session_keys() {
        let diff = r#"{"type":"file_diff","path":"src/a.rs","file":"b.rs","file_path":"c.rs","patch":"+k","additions":2,"deletions":1,"file_diff":"+let x=1;","changes":[{"path":"a.rs"}],"api_key":"dropme"}"#;
        let projected = project_payload_json(TranscriptKind::Diff, diff);
        for needle in [
            "file",
            "file_path",
            "patch",
            "additions",
            "deletions",
            "file_diff",
            "changes",
            "+let x=1;",
            "src/a.rs",
        ] {
            assert!(projected.contains(needle), "missing {needle}: {projected}");
        }
        assert!(!projected.contains("api_key"));

        let status = r#"{"type":"turn.completed","thread_id":"th-1","session_id":"s-1","cwd":"/home/x","goal_prompt":"PROMPT_A","turn_id":"t-1","stats":{"tokens":3,"secret_tokens":"SUFFIX_A"},"delta":{"text":"Bearer leak"}}"#;
        let projected = project_payload_json(TranscriptKind::Status, status);
        for forbidden in [
            "thread_id",
            "th-1",
            "session_id",
            "s-1",
            "cwd",
            "PROMPT_A",
            "SUFFIX_A",
            "delta",
            "leak",
        ] {
            assert!(
                !projected.contains(forbidden),
                "leaked {forbidden}: {projected}"
            );
        }
        assert!(projected.contains("stats"), "{projected}");
        assert!(projected.contains("\"tokens\":3"), "{projected}");
    }

    #[test]
    fn stream_event_wrappers_and_block_stop_project_safely_without_weakening_redaction() {
        let delta = r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi Bearer SECRET_A","extra":"drop"},"secret":"leak"}}"#;
        let out = project_stdout_lines(delta);
        assert!(out.contains("\"type\":\"stream_event\""), "{out}");
        assert!(out.contains("\"content_block_delta\""), "{out}");
        assert!(out.contains("\"index\":1"), "{out}");
        assert!(out.contains("Bearer [REDACTED]"), "{out}");
        for forbidden in ["SECRET_A", "extra", "secret", "leak"] {
            assert!(!out.contains(forbidden), "leaked {forbidden}: {out}");
        }

        let stop = r#"{"type":"stream_event","event":{"type":"content_block_stop","index":2}}"#;
        let projected = project_stdout_lines(stop);
        assert!(projected.contains("\"content_block_stop\""), "{projected}");
        assert!(projected.contains("\"index\":2"), "{projected}");

        let top_stop = project_stdout_lines(r#"{"type":"content_block_stop","index":3}"#);
        assert!(top_stop.contains("\"index\":3"), "{top_stop}");

        let top_delta = project_stdout_lines(
            r#"{"type":"content_block_delta","index":4,"delta":{"type":"text_delta","text":"ok"}}"#,
        );
        assert!(top_delta.contains("\"text\":\"ok\""), "{top_delta}");
        assert!(top_delta.contains("\"index\":4"), "{top_delta}");

        assert_eq!(
            project_stdout_lines(
                r#"{"type":"stream_event","event":{"type":"unexpected_event","index":0}}"#
            ),
            ""
        );
        assert_eq!(
            project_stdout_lines(
                r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"x"}}}"#
            ),
            ""
        );

        let start = r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-A","secret":"leak","usage":{"input_tokens":5}}}}"#;
        let projected = project_stdout_lines(start);
        assert!(projected.contains("\"id\":\"msg-A\""), "{projected}");
        assert!(!projected.contains("leak"), "{projected}");
        assert!(!projected.contains("input_tokens"), "{projected}");
    }
}
