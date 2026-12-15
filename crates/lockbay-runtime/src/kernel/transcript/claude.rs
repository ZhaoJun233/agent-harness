use super::{ParsedItem, extract_context_pct};
use lockbay_core::TranscriptKind;
use serde_json::{Value, json};

pub(super) fn parse(val: &Value) -> Vec<ParsedItem> {
    let Some(kind) = val.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };
    let ctx_pct = extract_context_pct(val);
    match kind {
        "assistant" => parse_assistant_blocks(val, ctx_pct),
        "user" => parse_user_blocks(val),
        "content_block_delta" => parse_delta(val),
        "diff" | "file_diff" => vec![ParsedItem::new(TranscriptKind::Diff, val.clone(), ctx_pct)],
        "system" | "result" | "status" | "error" => {
            vec![ParsedItem::new(
                TranscriptKind::Status,
                val.clone(),
                ctx_pct,
            )]
        }
        _ => Vec::new(),
    }
}

fn parse_assistant_blocks(val: &Value, ctx_pct: Option<u8>) -> Vec<ParsedItem> {
    let Some(blocks) = val
        .pointer("/message/content")
        .or_else(|| val.get("content"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("thinking") => {
                let text = block
                    .get("thinking")
                    .or_else(|| block.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                out.push(ParsedItem::new(
                    TranscriptKind::Thinking,
                    json!({ "text": text }),
                    ctx_pct,
                ));
            }
            Some("text") => {
                let text = block
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                out.push(ParsedItem::new(
                    TranscriptKind::Text,
                    json!({ "text": text }),
                    ctx_pct,
                ));
            }
            Some("tool_use") => {
                out.push(ParsedItem::new(
                    TranscriptKind::ToolCall,
                    json!({
                        "id": block.get("id"),
                        "name": block.get("name"),
                        "input": block.get("input"),
                    }),
                    ctx_pct,
                ));
            }
            _ => {}
        }
    }
    out
}

fn parse_user_blocks(val: &Value) -> Vec<ParsedItem> {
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
            out.push(ParsedItem::new(
                TranscriptKind::ToolResult,
                json!({
                    "tool_use_id": block.get("tool_use_id"),
                    "content": block.get("content"),
                    "is_error": block.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                }),
                None,
            ));
        }
    }
    out
}

fn parse_delta(val: &Value) -> Vec<ParsedItem> {
    let Some(delta) = val.get("delta") else {
        return Vec::new();
    };
    match delta.get("type").and_then(Value::as_str) {
        Some("thinking_delta") => vec![ParsedItem::new(
            TranscriptKind::Thinking,
            json!({ "text": delta.get("thinking").and_then(Value::as_str).unwrap_or_default() }),
            None,
        )],
        Some("text_delta") => vec![ParsedItem::new(
            TranscriptKind::Text,
            json!({ "text": delta.get("text").and_then(Value::as_str).unwrap_or_default() }),
            None,
        )],
        _ => Vec::new(),
    }
}
