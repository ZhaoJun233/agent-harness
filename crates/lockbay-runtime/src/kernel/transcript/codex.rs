use super::{ParsedItem, extract_context_pct};
use lockbay_core::TranscriptKind;
use serde_json::{Value, json};

pub(super) fn parse(val: &Value) -> Vec<ParsedItem> {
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
        "thread.started" | "turn.started" | "turn.completed" | "turn.failed" | "error" => {
            vec![ParsedItem::new(
                TranscriptKind::Status,
                val.clone(),
                ctx_pct,
            )]
        }
        _ => Vec::new(),
    }
}

fn parse_item(ev_type: &str, item: &Value, ctx_pct: Option<u8>) -> Vec<ParsedItem> {
    let Some(kind) = item.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };
    match kind {
        "reasoning" => vec![ParsedItem::new(
            TranscriptKind::Thinking,
            json!({ "text": item.get("text").and_then(Value::as_str).unwrap_or_default() }),
            ctx_pct,
        )],
        "agent_message" | "message" => vec![ParsedItem::new(
            TranscriptKind::Text,
            json!({ "text": item.get("text").and_then(Value::as_str).unwrap_or_default() }),
            ctx_pct,
        )],
        "command_execution" | "mcp_tool_call" | "function_call" => {
            let out_kind = if ev_type == "item.completed" {
                TranscriptKind::ToolResult
            } else {
                TranscriptKind::ToolCall
            };
            vec![ParsedItem::new(out_kind, item.clone(), ctx_pct)]
        }
        "file_change" => vec![ParsedItem::new(TranscriptKind::Diff, item.clone(), ctx_pct)],
        _ => Vec::new(),
    }
}
