use super::{ParsedItem, extract_context_pct};
use lockbay_core::TranscriptKind;
use serde_json::{Value, json};

pub(super) fn parse(val: &Value) -> Vec<ParsedItem> {
    let Some(ev_type) = val.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };
    let ctx_pct = extract_context_pct(val);
    match ev_type {
        "thought" | "thinking" => vec![ParsedItem::new(
            TranscriptKind::Thinking,
            json!({ "text": val.get("content").or_else(|| val.get("text")).and_then(Value::as_str).unwrap_or_default() }),
            ctx_pct,
        )],
        "message" => {
            if matches!(
                val.get("role").and_then(Value::as_str),
                Some("assistant" | "model") | None
            ) {
                vec![ParsedItem::new(
                    TranscriptKind::Text,
                    json!({ "text": val.get("content").or_else(|| val.get("text")).and_then(Value::as_str).unwrap_or_default() }),
                    ctx_pct,
                )]
            } else {
                Vec::new()
            }
        }
        "tool_use" | "function_call" => {
            vec![ParsedItem::new(
                TranscriptKind::ToolCall,
                val.clone(),
                ctx_pct,
            )]
        }
        "tool_result" | "function_response" => vec![ParsedItem::new(
            TranscriptKind::ToolResult,
            val.clone(),
            ctx_pct,
        )],
        "diff" | "file_diff" => vec![ParsedItem::new(TranscriptKind::Diff, val.clone(), ctx_pct)],
        "init" | "result" | "status" | "error" => {
            vec![ParsedItem::new(
                TranscriptKind::Status,
                val.clone(),
                ctx_pct,
            )]
        }
        _ => Vec::new(),
    }
}
