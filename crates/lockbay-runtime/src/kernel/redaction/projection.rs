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
    let kind = match ev_type {
        "assistant" | "user" | "content_block_delta" | "thought" | "thinking" | "message" => {
            TranscriptKind::Status
        }
        "diff" | "file_diff" => TranscriptKind::Diff,
        "tool_use" | "function_call" => TranscriptKind::ToolCall,
        "tool_result" | "function_response" => TranscriptKind::ToolResult,
        _ => TranscriptKind::Status,
    };
    let mut out = Map::new();
    for (key, item) in map {
        if key == "delta" && ev_type == "content_block_delta" {
            out.insert(key.clone(), sanitize_nested(item.clone()));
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
        out.insert(key.clone(), sanitize_nested(item.clone()));
    }
    let _ = kind;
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
}
