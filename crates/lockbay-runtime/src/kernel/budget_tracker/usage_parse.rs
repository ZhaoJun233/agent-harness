use super::usage_key::event_key;
use super::usage_tokens::{
    claude_tokens, codex_tokens, decimal_cost, gemini_tokens, minor_cost, usage_object_tokens,
};
use serde_json::Value;

/// Provider protocol baselines locked by the capability matrix and fixture tests.
#[allow(dead_code)]
pub(super) const CLAUDE_PROTOCOL: &str = "claude-code/2.1 stream-json";
#[allow(dead_code)]
pub(super) const CODEX_PROTOCOL: &str = "codex-cli/0.178 exec --json";
#[allow(dead_code)]
pub(super) const GEMINI_PROTOCOL: &str = "gemini-cli/0.1 stream-json";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum CostInput {
    Minor(i64),
    Decimal(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct EventCost {
    pub(super) currency: String,
    pub(super) input: CostInput,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum ParsedEvent {
    ClaudeMessage {
        key: String,
        tokens: i64,
        cost: Option<EventCost>,
    },
    ClaudeResult {
        key: String,
        tokens: Option<i64>,
        cost: Option<EventCost>,
    },
    Immediate {
        key: String,
        tokens: Option<i64>,
        cost: Option<EventCost>,
    },
}

#[cfg(test)]
pub(super) fn parse_event(val: &Value) -> Option<ParsedEvent> {
    parse_event_scoped(val, None)
}

pub(super) fn parse_event_scoped(val: &Value, exec_scope: Option<&str>) -> Option<ParsedEvent> {
    let event_type = val.get("type").and_then(Value::as_str);
    match event_type {
        Some("usage") => parse_legacy(val, exec_scope),
        Some("assistant") if val.pointer("/message/usage").is_some() => {
            parse_claude_message(val, exec_scope)
        }
        Some("result") if val.get("stats").is_some_and(Value::is_object) => {
            parse_gemini_result(val, exec_scope)
        }
        Some("result") => parse_claude_result(val, exec_scope),
        Some("turn.completed") => parse_codex_turn(val, exec_scope),
        _ => parse_generic(val, exec_scope),
    }
}

fn parse_legacy(val: &Value, scope: Option<&str>) -> Option<ParsedEvent> {
    let tokens = val
        .get("tokens")
        .and_then(Value::as_i64)
        .filter(|tokens| *tokens > 0)
        .or_else(|| usage_object_tokens(val));
    let cost = minor_cost(val);
    if tokens.is_none() && cost.is_none() {
        return None;
    }
    let canonical = val.to_string();
    let key = event_key(
        "legacy",
        val,
        &[
            "usage",
            &format!("{tokens:?}"),
            &cost_fingerprint(cost.as_ref()),
            &canonical,
        ],
        scope,
    );
    Some(ParsedEvent::Immediate { key, tokens, cost })
}

fn parse_claude_message(val: &Value, scope: Option<&str>) -> Option<ParsedEvent> {
    let usage = val.pointer("/message/usage")?;
    let tokens = claude_tokens(usage)?;
    let cost = decimal_cost(val, &["/total_cost_usd", "/cost_usd"]).or_else(|| minor_cost(val));
    let canonical = val.to_string();
    let key = event_key(
        "claude-msg",
        val,
        &[
            "message",
            &tokens.to_string(),
            &cost_fingerprint(cost.as_ref()),
            &canonical,
        ],
        scope,
    );
    Some(ParsedEvent::ClaudeMessage { key, tokens, cost })
}

fn parse_claude_result(val: &Value, scope: Option<&str>) -> Option<ParsedEvent> {
    let tokens = val
        .get("usage")
        .filter(|u| u.is_object())
        .and_then(claude_tokens);
    let cost = decimal_cost(val, &["/total_cost_usd", "/cost_usd"]).or_else(|| minor_cost(val));
    let key = event_key(
        "claude-result",
        val,
        &[
            "result",
            &format!("{tokens:?}"),
            &cost_fingerprint(cost.as_ref()),
        ],
        scope,
    );
    Some(ParsedEvent::ClaudeResult { key, tokens, cost })
}

fn parse_codex_turn(val: &Value, scope: Option<&str>) -> Option<ParsedEvent> {
    let usage = val.get("usage").filter(|u| u.is_object())?;
    let tokens = codex_tokens(usage);
    let cost = decimal_cost(val, &["/total_cost_usd", "/cost_usd"]).or_else(|| minor_cost(val));
    if tokens.is_none() && cost.is_none() {
        return None;
    }
    let canonical = val.to_string();
    let key = event_key(
        "codex-turn",
        val,
        &[
            "turn.completed",
            &format!("{tokens:?}"),
            &cost_fingerprint(cost.as_ref()),
            &canonical,
        ],
        scope,
    );
    Some(ParsedEvent::Immediate { key, tokens, cost })
}

fn parse_gemini_result(val: &Value, scope: Option<&str>) -> Option<ParsedEvent> {
    let stats = val.get("stats")?;
    let tokens = gemini_tokens(stats);
    let cost = decimal_cost(
        val,
        &[
            "/stats/total_cost_usd",
            "/stats/cost_usd",
            "/total_cost_usd",
            "/cost_usd",
        ],
    )
    .or_else(|| minor_cost(val))
    .or_else(|| minor_cost(stats));
    if tokens.is_none() && cost.is_none() {
        return None;
    }
    let canonical = val.to_string();
    let key = event_key(
        "gemini-result",
        val,
        &[
            "result",
            &format!("{tokens:?}"),
            &cost_fingerprint(cost.as_ref()),
            &canonical,
        ],
        scope,
    );
    Some(ParsedEvent::Immediate { key, tokens, cost })
}

fn parse_generic(val: &Value, scope: Option<&str>) -> Option<ParsedEvent> {
    if !val.get("usage").is_some_and(Value::is_object) {
        return None;
    }
    let tokens = usage_object_tokens(val);
    let cost = minor_cost(val);
    if tokens.is_none() && cost.is_none() {
        return None;
    }
    let canonical = val.to_string();
    let key = event_key(
        "generic",
        val,
        &[
            "generic",
            &format!("{tokens:?}"),
            &cost_fingerprint(cost.as_ref()),
            &canonical,
        ],
        scope,
    );
    Some(ParsedEvent::Immediate { key, tokens, cost })
}

fn cost_fingerprint(cost: Option<&EventCost>) -> String {
    match cost {
        None => "none".to_owned(),
        Some(cost) => match &cost.input {
            CostInput::Minor(minor) => format!("{}:{minor}", cost.currency),
            CostInput::Decimal(raw) => format!("{}:{raw}", cost.currency),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn locked_provider_fixtures_distinguish_incremental_cumulative_and_cache_subset() {
        // Claude /message/usage: additive cache buckets.
        let claude = parse_event(&json!({
            "type":"assistant",
            "message":{
                "id":"msg_1",
                "content":[{"type":"text","text":"hi"}],
                "usage":{"input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":3,"cache_read_input_tokens":5}
            }
        }))
        .unwrap_or_else(|| panic!("claude fixture rejected"));
        match claude {
            ParsedEvent::ClaudeMessage { tokens, .. } => assert_eq!(tokens, 20),
            other => panic!("unexpected: {other:?}"),
        }
        let claude_result = parse_event(&json!({
            "type":"result","subtype":"success","total_cost_usd":0.0123,
            "usage":{"input_tokens":10,"output_tokens":2}
        }))
        .unwrap_or_else(|| panic!("claude result rejected"));
        match claude_result {
            ParsedEvent::ClaudeResult { tokens, cost, .. } => {
                assert_eq!(tokens, Some(12));
                let cost = cost.unwrap_or_else(|| panic!("missing cost"));
                assert_eq!(cost.currency, "USD");
                assert_eq!(cost.input, CostInput::Decimal("0.0123".to_owned()));
            }
            other => panic!("unexpected: {other:?}"),
        }

        // Codex turn.completed.usage: cached_input_tokens is a subset of input_tokens.
        let codex = parse_event(&json!({
            "type":"turn.completed","turn_id":"t-1",
            "usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":20}
        }))
        .unwrap_or_else(|| panic!("codex fixture rejected"));
        match codex {
            ParsedEvent::Immediate { tokens, cost, .. } => {
                assert_eq!(tokens, Some(120));
                assert!(cost.is_none(), "unknown cost must stay missing");
            }
            other => panic!("unexpected: {other:?}"),
        }

        // Gemini result.stats: total_tokens is cumulative; cached is subset.
        let gemini = parse_event(&json!({
            "type":"result","stats":{"input_tokens":100,"output_tokens":20,"cached_tokens":40,"total_tokens":120}
        }))
        .unwrap_or_else(|| panic!("gemini fixture rejected"));
        match gemini {
            ParsedEvent::Immediate { tokens, cost, .. } => {
                assert_eq!(tokens, Some(120));
                assert!(cost.is_none());
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn stable_keys_are_deterministic_namespaced_and_replayable() {
        let line = json!({"type":"turn.completed","turn_id":"t-9","usage":{"input_tokens":5,"output_tokens":1}});
        let first = parse_event(&line).unwrap_or_else(|| panic!("missing event"));
        let second = parse_event(&line).unwrap_or_else(|| panic!("missing event"));
        let key = match first {
            ParsedEvent::Immediate { key, .. } => key,
            other => panic!("unexpected: {other:?}"),
        };
        let key2 = match second {
            ParsedEvent::Immediate { key, .. } => key,
            other => panic!("unexpected: {other:?}"),
        };
        assert_eq!(key, key2);
        assert!(key.starts_with("lb1:codex-turn:"));
        assert!(key.len() <= 128 && key.bytes().all(|b| b.is_ascii_graphic()));
    }
}
