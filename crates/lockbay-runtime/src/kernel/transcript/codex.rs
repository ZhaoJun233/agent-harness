use super::{Frame, ParsedItem, extract_context_pct};
use lockbay_core::TranscriptKind;
use serde_json::Value;

/// Locked Codex CLI `codex exec --json` protocol baseline (verified >= 0.178).
pub const PROTOCOL_VERSION: &str = "codex-cli/0.178 exec --json";

pub(super) fn parse_frames(val: &Value) -> Vec<Frame> {
    let Some(ev_type) = val.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };
    let ctx_pct = extract_context_pct(val);
    match ev_type {
        "item.started" | "item.updated" | "item.completed" => {
            let Some(item) = val.get("item") else {
                return Vec::new();
            };
            parse_item(ev_type, item, ctx_pct)
        }
        "thread.started" | "turn.started" | "status" => status(val, ctx_pct),
        "turn.completed" | "turn.failed" | "error" => {
            let mut out = vec![Frame::Boundary];
            out.extend(status(val, ctx_pct));
            out
        }
        _ => Vec::new(),
    }
}

fn status(val: &Value, ctx_pct: Option<u8>) -> Vec<Frame> {
    vec![Frame::Item(ParsedItem::new(
        TranscriptKind::Status,
        val.clone(),
        ctx_pct,
    ))]
}

fn parse_item(ev_type: &str, item: &Value, ctx_pct: Option<u8>) -> Vec<Frame> {
    let Some(kind) = item.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };
    let scope = item
        .get("id")
        .and_then(Value::as_str)
        .map(|id| format!("item:{id}"));
    let text = || {
        item.get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    match kind {
        "reasoning" | "agent_message" | "message" => {
            let out_kind = if kind == "reasoning" {
                TranscriptKind::Thinking
            } else {
                TranscriptKind::Text
            };
            let frame = if ev_type == "item.updated" {
                Frame::Snapshot {
                    kind: out_kind,
                    text: text(),
                    context_pct: ctx_pct,
                    scope,
                }
            } else {
                Frame::Complete {
                    kind: out_kind,
                    text: text(),
                    context_pct: ctx_pct,
                    scope,
                }
            };
            vec![frame]
        }
        "command_execution" | "mcp_tool_call" | "function_call" => {
            let out_kind = if ev_type == "item.completed" {
                TranscriptKind::ToolResult
            } else {
                TranscriptKind::ToolCall
            };
            vec![Frame::Item(ParsedItem::new(
                out_kind,
                item.clone(),
                ctx_pct,
            ))]
        }
        "file_change" => vec![Frame::Item(ParsedItem::new(
            TranscriptKind::Diff,
            item.clone(),
            ctx_pct,
        ))],
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::transcript::{DeltaBuffer, DeltaConfig, TranscriptFormat, parse_line};

    /// Version-locked fixtures for Codex CLI 0.178 `exec --json` protocol.
    const FIXTURE_FIRST_TURN: &[&str] = &[
        r#"{"type":"thread.started","thread_id":"th-1"}"#,
        r#"{"type":"turn.started","turn_id":"turn-1"}"#,
        r#"{"type":"item.completed","item":{"id":"item-1","type":"reasoning","text":"plan"}}"#,
        r#"{"type":"item.started","item":{"id":"item-2","type":"command_execution","command":"git status"}}"#,
        r#"{"type":"item.completed","item":{"id":"item-2","type":"command_execution","exit_code":0,"aggregated_output":"clean"}}"#,
        r#"{"type":"item.completed","item":{"id":"item-3","type":"agent_message","text":"Done."}}"#,
        r#"{"type":"turn.completed","turn_id":"turn-1","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":20}}"#,
    ];
    const FIXTURE_CONTINUATION: &[&str] = &[
        r#"{"type":"turn.started","turn_id":"turn-2"}"#,
        r#"{"type":"item.completed","item":{"id":"item-4","type":"agent_message","text":"Continued."}}"#,
        r#"{"type":"turn.completed","turn_id":"turn-2","usage":{"input_tokens":30,"cached_input_tokens":10,"output_tokens":5}}"#,
    ];
    const FIXTURE_STREAM: &[&str] = &[
        r#"{"type":"item.started","item":{"id":"item-9","type":"agent_message","text":""}}"#,
        r#"{"type":"item.updated","item":{"id":"item-9","type":"agent_message","text":"Hel"}}"#,
        r#"{"type":"item.updated","item":{"id":"item-9","type":"agent_message","text":"Hello"}}"#,
        r#"{"type":"item.completed","item":{"id":"item-9","type":"agent_message","text":"Hello world"}}"#,
    ];
    const FIXTURE_ERROR: &str =
        r#"{"type":"turn.failed","turn_id":"turn-9","error":{"message":"boom"}}"#;

    #[test]
    fn locked_first_turn_continuation_terminal_and_error_fixtures_parse() {
        assert_eq!(PROTOCOL_VERSION, "codex-cli/0.178 exec --json");
        let first: Vec<_> = FIXTURE_FIRST_TURN
            .iter()
            .flat_map(|line| parse_line(TranscriptFormat::Codex, line))
            .collect();
        assert_eq!(first[0].kind, TranscriptKind::Status);
        assert!(first.iter().any(|i| i.kind == TranscriptKind::Thinking));
        assert!(first.iter().any(|i| i.kind == TranscriptKind::ToolCall));
        assert!(first.iter().any(|i| i.kind == TranscriptKind::ToolResult));
        assert!(first.iter().any(|i| i.kind == TranscriptKind::Text));

        let cont: Vec<_> = FIXTURE_CONTINUATION
            .iter()
            .flat_map(|line| parse_line(TranscriptFormat::Codex, line))
            .collect();
        assert_eq!(cont[0].kind, TranscriptKind::Status);
        assert!(cont[1].payload_json.contains("Continued."));
        assert!(cont[1].context_pct.is_none());
        let error = parse_line(TranscriptFormat::Codex, FIXTURE_ERROR);
        assert_eq!(error.len(), 1);
        assert_eq!(error[0].kind, TranscriptKind::Status);
    }

    #[test]
    fn snapshot_and_complete_messages_dedup_in_delta_buffer() {
        let mut buf = DeltaBuffer::new(DeltaConfig::default());
        let mut text = String::new();
        for (idx, line) in FIXTURE_STREAM.iter().enumerate() {
            for item in buf.push_line(TranscriptFormat::Codex, line, 2000 + idx as u64) {
                if item.kind == TranscriptKind::Text {
                    let value: Value =
                        serde_json::from_str(&item.payload_json).unwrap_or(Value::Null);
                    text.push_str(value.get("text").and_then(Value::as_str).unwrap_or(""));
                }
            }
        }
        for item in buf.finish() {
            if item.kind == TranscriptKind::Text {
                let value: Value = serde_json::from_str(&item.payload_json).unwrap_or(Value::Null);
                text.push_str(value.get("text").and_then(Value::as_str).unwrap_or(""));
            }
        }
        assert_eq!(text, "Hello world");
    }
}
