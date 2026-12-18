use super::{Frame, ParsedItem, extract_context_pct};
use lockbay_core::TranscriptKind;
use serde_json::{Value, json};

/// Locked Claude Code `--output-format stream-json` protocol baseline (verified >= 2.1).
pub const PROTOCOL_VERSION: &str = "claude-code/2.1 stream-json";

pub(super) fn parse_frames(val: &Value) -> Vec<Frame> {
    let ev_type = val.get("type").and_then(Value::as_str);
    if ev_type == Some("stream_event") {
        let Some(event) = val.get("event") else {
            return Vec::new();
        };
        let ctx_pct = extract_context_pct(val).or_else(|| extract_context_pct(event));
        return parse_stream_event(event, ctx_pct);
    }
    let Some(kind) = ev_type else {
        return Vec::new();
    };
    let ctx_pct = extract_context_pct(val);
    match kind {
        "assistant" => parse_assistant_blocks(val, ctx_pct),
        "user" => parse_user_blocks(val),
        "message_start" => vec![Frame::MessageStart {
            id: message_id(val),
        }],
        "message_stop" => vec![Frame::MessageStop],
        "content_block_delta" => parse_delta(val, None),
        "content_block_stop" => vec![Frame::BlockEnd {
            block: val.get("index").and_then(Value::as_u64),
        }],
        "diff" | "file_diff" => vec![Frame::Item(ParsedItem::new(
            TranscriptKind::Diff,
            val.clone(),
            ctx_pct,
        ))],
        "system" | "status" => status(val, ctx_pct),
        "result" | "error" => {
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

fn parse_stream_event(event: &Value, ctx_pct: Option<u8>) -> Vec<Frame> {
    match event.get("type").and_then(Value::as_str) {
        Some("content_block_delta") => parse_delta(event, ctx_pct),
        Some("content_block_stop") => vec![Frame::BlockEnd {
            block: event.get("index").and_then(Value::as_u64),
        }],
        Some("message_start") => vec![Frame::MessageStart {
            id: message_id(event),
        }],
        Some("message_stop") => vec![Frame::MessageStop],
        Some("message_delta" | "content_block_start") => vec![Frame::Noop],
        _ => vec![Frame::Noop],
    }
}

fn message_id(val: &Value) -> Option<String> {
    val.pointer("/message/id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

fn parse_assistant_blocks(val: &Value, ctx_pct: Option<u8>) -> Vec<Frame> {
    let Some(blocks) = val
        .pointer("/message/content")
        .or_else(|| val.get("content"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let msg_id = val
        .pointer("/message/id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut out = Vec::new();
    for (block_index, block) in blocks.iter().enumerate() {
        let scope = Some(format!("cm:{msg_id}:b:{block_index}"));
        match block.get("type").and_then(Value::as_str) {
            Some("thinking") => {
                let text = block
                    .get("thinking")
                    .or_else(|| block.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                out.push(Frame::Complete {
                    kind: TranscriptKind::Thinking,
                    text: text.to_owned(),
                    context_pct: ctx_pct,
                    scope: scope.clone(),
                });
            }
            Some("text") => {
                let text = block
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                out.push(Frame::Complete {
                    kind: TranscriptKind::Text,
                    text: text.to_owned(),
                    context_pct: ctx_pct,
                    scope: scope.clone(),
                });
            }
            Some("tool_use") => {
                out.push(Frame::Item(ParsedItem::new(
                    TranscriptKind::ToolCall,
                    json!({
                        "id": block.get("id"),
                        "name": block.get("name"),
                        "input": block.get("input"),
                    }),
                    ctx_pct,
                )));
            }
            _ => {}
        }
    }
    out.push(Frame::MessageEnd);
    out
}

fn parse_user_blocks(val: &Value) -> Vec<Frame> {
    let Some(blocks) = val
        .pointer("/message/content")
        .or_else(|| val.get("content"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("tool_result") {
            out.push(Frame::Item(ParsedItem::new(
                TranscriptKind::ToolResult,
                json!({
                    "tool_use_id": block.get("tool_use_id"),
                    "content": block.get("content"),
                    "is_error": block.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                }),
                None,
            )));
        }
    }
    out
}

fn parse_delta(val: &Value, _ctx_pct: Option<u8>) -> Vec<Frame> {
    let Some(delta) = val.get("delta") else {
        return Vec::new();
    };
    let scope = val
        .get("index")
        .and_then(Value::as_u64)
        .map(|index| format!("cb:{index}"));
    match delta.get("type").and_then(Value::as_str) {
        Some("thinking_delta") => vec![Frame::Delta {
            kind: TranscriptKind::Thinking,
            text: delta
                .get("thinking")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            scope,
        }],
        Some("text_delta") => vec![Frame::Delta {
            kind: TranscriptKind::Text,
            text: delta
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            scope,
        }],
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::transcript::{DeltaBuffer, DeltaConfig, TranscriptFormat, parse_line};

    /// Version-locked fixtures for Claude Code 2.1 stream-json protocol.
    const FIXTURE_FIRST_TURN: &[&str] = &[
        r#"{"type":"system","subtype":"init","session_id":"sess-1","model":"claude-sonnet-5-5"}"#,
        r#"{"type":"assistant","session_id":"sess-1","message":{"id":"msg_1","content":[{"type":"text","text":"Hello"}],"usage":{"input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":1,"cache_read_input_tokens":3}}}"#,
        r#"{"type":"result","subtype":"success","session_id":"sess-1","total_cost_usd":0.0123,"usage":{"input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":1,"cache_read_input_tokens":3}}"#,
    ];
    const FIXTURE_CONTINUATION: &[&str] = &[
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok","is_error":false}]}}"#,
        r#"{"type":"assistant","session_id":"sess-1","message":{"id":"msg_2","content":[{"type":"tool_use","id":"t2","name":"ls","input":{}}],"usage":{"input_tokens":4,"output_tokens":1}}}"#,
        r#"{"type":"assistant","session_id":"sess-1","message":{"id":"msg_3","content":[{"type":"text","text":"Second answer"}],"usage":{"input_tokens":6,"output_tokens":3}}}"#,
    ];
    const FIXTURE_STREAM: &[&str] = &[
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_s"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan "}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_stop","index":0}}"#,
        r#"{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hel"}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"lo "}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_stop","index":1}}"#,
        r#"{"type":"assistant","message":{"id":"msg_s","content":[{"type":"text","text":"Hello world"}]}}"#,
    ];
    const FIXTURE_TERMINAL: &str =
        r#"{"type":"result","subtype":"success","total_cost_usd":0.5,"num_turns":1}"#;
    const FIXTURE_ERROR: &str =
        r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;

    #[test]
    fn locked_first_turn_continuation_terminal_and_error_fixtures_parse() {
        assert_eq!(PROTOCOL_VERSION, "claude-code/2.1 stream-json");
        let first: Vec<_> = FIXTURE_FIRST_TURN
            .iter()
            .flat_map(|line| parse_line(TranscriptFormat::Claude, line))
            .collect();
        assert_eq!(first[0].kind, TranscriptKind::Status);
        assert_eq!(first[1].kind, TranscriptKind::Text);
        assert!(first[1].payload_json.contains("Hello"));
        assert!(first[1].context_pct.is_none());
        assert_eq!(first[2].kind, TranscriptKind::Status);

        let cont: Vec<_> = FIXTURE_CONTINUATION
            .iter()
            .flat_map(|line| parse_line(TranscriptFormat::Claude, line))
            .collect();
        assert_eq!(cont[0].kind, TranscriptKind::ToolResult);
        assert_eq!(cont[1].kind, TranscriptKind::ToolCall);
        assert_eq!(cont[2].kind, TranscriptKind::Text);
        assert!(cont[2].payload_json.contains("Second answer"));

        let terminal = parse_line(TranscriptFormat::Claude, FIXTURE_TERMINAL);
        assert_eq!(terminal.len(), 1);
        assert_eq!(terminal[0].kind, TranscriptKind::Status);
        let error = parse_line(TranscriptFormat::Claude, FIXTURE_ERROR);
        assert_eq!(error.len(), 1);
        assert_eq!(error[0].kind, TranscriptKind::Status);
        assert!(error[0].payload_json.contains("overloaded_error"));
    }

    #[test]
    fn stream_deltas_are_buffered_and_deduped_against_complete_message() {
        let mut buf = DeltaBuffer::new(DeltaConfig::default());
        let mut text = String::new();
        let mut thinking = String::new();
        for (idx, line) in FIXTURE_STREAM.iter().enumerate() {
            for item in buf.push_line(TranscriptFormat::Claude, line, 1000 + idx as u64) {
                let value: Value = serde_json::from_str(&item.payload_json).unwrap_or(Value::Null);
                let chunk = value.get("text").and_then(Value::as_str).unwrap_or("");
                match item.kind {
                    TranscriptKind::Text => text.push_str(chunk),
                    TranscriptKind::Thinking => thinking.push_str(chunk),
                    _ => {}
                }
            }
        }
        for item in buf.finish() {
            let value: Value = serde_json::from_str(&item.payload_json).unwrap_or(Value::Null);
            let chunk = value.get("text").and_then(Value::as_str).unwrap_or("");
            match item.kind {
                TranscriptKind::Text => text.push_str(chunk),
                TranscriptKind::Thinking => thinking.push_str(chunk),
                _ => {}
            }
        }
        assert_eq!(thinking, "plan ");
        assert_eq!(text, "Hello world");
    }
}
