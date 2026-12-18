use super::{Frame, ParsedItem, extract_context_pct};
use lockbay_core::TranscriptKind;
use serde_json::Value;

/// Locked Gemini CLI `--output-format stream-json` protocol baseline (verified >= 0.1).
pub const PROTOCOL_VERSION: &str = "gemini-cli/0.1 stream-json";

pub(super) fn parse_frames(val: &Value) -> Vec<Frame> {
    let Some(ev_type) = val.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };
    let ctx_pct = extract_context_pct(val);
    match ev_type {
        "thought" | "thinking" => vec![text_frame(val, TranscriptKind::Thinking, ctx_pct)],
        "message" => {
            if matches!(
                val.get("role").and_then(Value::as_str),
                Some("assistant" | "model") | None
            ) {
                vec![text_frame(val, TranscriptKind::Text, ctx_pct)]
            } else {
                vec![Frame::Noop]
            }
        }
        "tool_use" | "function_call" => vec![Frame::Item(ParsedItem::new(
            TranscriptKind::ToolCall,
            val.clone(),
            ctx_pct,
        ))],
        "tool_result" | "function_response" => vec![Frame::Item(ParsedItem::new(
            TranscriptKind::ToolResult,
            val.clone(),
            ctx_pct,
        ))],
        "diff" | "file_diff" => vec![Frame::Item(ParsedItem::new(
            TranscriptKind::Diff,
            val.clone(),
            ctx_pct,
        ))],
        "init" | "status" => vec![Frame::Item(ParsedItem::new(
            TranscriptKind::Status,
            val.clone(),
            ctx_pct,
        ))],
        "result" | "error" => {
            let mut out = vec![Frame::Boundary];
            out.push(Frame::Item(ParsedItem::new(
                TranscriptKind::Status,
                val.clone(),
                ctx_pct,
            )));
            out
        }
        _ => Vec::new(),
    }
}

fn text_frame(val: &Value, kind: TranscriptKind, ctx_pct: Option<u8>) -> Frame {
    let text = val
        .get("content")
        .or_else(|| val.get("text"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if val.get("delta").and_then(Value::as_bool) == Some(true) {
        Frame::Delta {
            kind,
            text,
            scope: None,
        }
    } else {
        Frame::Complete {
            kind,
            text,
            context_pct: ctx_pct,
            scope: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::transcript::{DeltaBuffer, DeltaConfig, TranscriptFormat, parse_line};

    /// Version-locked fixtures for Gemini CLI 0.1 stream-json protocol.
    const FIXTURE_FIRST_TURN: &[&str] = &[
        r#"{"type":"init","session_id":"g-1","model":"gemini-2.5-pro"}"#,
        r#"{"type":"thought","content":"thinking step"}"#,
        r#"{"type":"message","role":"model","content":"Answer one"}"#,
        r#"{"type":"result","status":"success","stats":{"input_tokens":100,"output_tokens":20,"cached_tokens":40,"total_tokens":120}}"#,
    ];
    const FIXTURE_CONTINUATION: &[&str] = &[
        r#"{"type":"message","role":"user","content":"next"}"#,
        r#"{"type":"message","role":"model","content":"Answer two"}"#,
        r#"{"type":"result","status":"success","stats":{"total_tokens":30}}"#,
    ];
    const FIXTURE_STREAM: &[&str] = &[
        r#"{"type":"message","role":"model","content":"Hel","delta":true}"#,
        r#"{"type":"message","role":"model","content":"lo ","delta":true}"#,
        r#"{"type":"message","role":"model","content":"Hello world"}"#,
    ];
    const FIXTURE_ERROR: &str = r#"{"type":"error","message":"quota exceeded"}"#;

    #[test]
    fn locked_first_turn_continuation_terminal_and_error_fixtures_parse() {
        assert_eq!(PROTOCOL_VERSION, "gemini-cli/0.1 stream-json");
        let first: Vec<_> = FIXTURE_FIRST_TURN
            .iter()
            .flat_map(|line| parse_line(TranscriptFormat::Gemini, line))
            .collect();
        assert_eq!(first[0].kind, TranscriptKind::Status);
        assert_eq!(first[1].kind, TranscriptKind::Thinking);
        assert_eq!(first[2].kind, TranscriptKind::Text);
        assert!(first[2].payload_json.contains("Answer one"));
        assert!(first[2].context_pct.is_none());
        assert_eq!(first[3].kind, TranscriptKind::Status);

        let cont: Vec<_> = FIXTURE_CONTINUATION
            .iter()
            .flat_map(|line| parse_line(TranscriptFormat::Gemini, line))
            .collect();
        // User role is ignored; model message and terminal result remain.
        assert_eq!(cont.len(), 2);
        assert_eq!(cont[1].kind, TranscriptKind::Status);
        assert!(cont[0].payload_json.contains("Answer two"));
        let error = parse_line(TranscriptFormat::Gemini, FIXTURE_ERROR);
        assert_eq!(error.len(), 1);
        assert_eq!(error[0].kind, TranscriptKind::Status);
    }

    #[test]
    fn delta_chunks_dedup_against_final_message() {
        let mut buf = DeltaBuffer::new(DeltaConfig::default());
        let mut text = String::new();
        for (idx, line) in FIXTURE_STREAM.iter().enumerate() {
            for item in buf.push_line(TranscriptFormat::Gemini, line, 3000 + idx as u64) {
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
