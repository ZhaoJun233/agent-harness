use super::usage_parse::{CostInput, EventCost};
use serde_json::Value;

pub(super) fn usage_object_tokens(val: &Value) -> Option<i64> {
    let usage = val.get("usage")?;
    if let Some(total) = num_i64(usage.get("total_tokens")).filter(|total| *total > 0) {
        return Some(total);
    }
    let input = num_i64(usage.get("input_tokens")).unwrap_or(0).max(0);
    let output = num_i64(usage.get("output_tokens")).unwrap_or(0).max(0);
    let sum = i128::from(input).saturating_add(i128::from(output));
    tokens_from_sum(sum).or_else(|| num_i64(usage.get("tokens")).filter(|tokens| *tokens > 0))
}

/// Claude input/cache fields are disjoint additive buckets (cache is not a subset of input).
pub(super) fn claude_tokens(usage: &Value) -> Option<i64> {
    if let Some(total) = num_i64(usage.get("total_tokens")).filter(|total| *total > 0) {
        return Some(total);
    }
    let mut sum = 0i128;
    for key in [
        "input_tokens",
        "output_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ] {
        if let Some(value) = num_i64(usage.get(key)).filter(|value| *value > 0) {
            sum = sum.saturating_add(i128::from(value));
        }
    }
    tokens_from_sum(sum)
}

/// Codex `cached_input_tokens` is a subset of `input_tokens` and is never added twice.
pub(super) fn codex_tokens(usage: &Value) -> Option<i64> {
    let input = num_i64(usage.get("input_tokens")).or_else(|| num_i64(usage.get("prompt_tokens")));
    let output =
        num_i64(usage.get("output_tokens")).or_else(|| num_i64(usage.get("completion_tokens")));
    let total_field = num_i64(usage.get("total_tokens")).filter(|total| *total > 0);
    if input.is_none() && output.is_none() {
        if let Some(total) = total_field {
            return Some(total);
        }
        return num_i64(usage.get("cached_input_tokens"))
            .or_else(|| num_i64(usage.get("cached_tokens")))
            .filter(|cached| *cached > 0);
    }
    let sum = i128::from(input.unwrap_or(0).max(0))
        .saturating_add(i128::from(output.unwrap_or(0).max(0)));
    tokens_from_sum(sum).or(total_field)
}

/// Gemini `cached_tokens` is a subset; explicit `total_tokens` is already cumulative.
pub(super) fn gemini_tokens(stats: &Value) -> Option<i64> {
    if let Some(total) = num_i64(stats.get("total_tokens")).filter(|total| *total > 0) {
        return Some(total);
    }
    if let Some(tokens) = num_i64(stats.get("tokens")).filter(|tokens| *tokens > 0) {
        return Some(tokens);
    }
    let input = num_i64(stats.get("input_tokens"))
        .or_else(|| num_i64(stats.get("prompt_tokens")))
        .unwrap_or(0)
        .max(0);
    let output = num_i64(stats.get("output_tokens"))
        .or_else(|| num_i64(stats.get("completion_tokens")))
        .unwrap_or(0)
        .max(0);
    let thoughts = num_i64(stats.get("thoughts_tokens"))
        .or_else(|| num_i64(stats.get("thought_tokens")))
        .unwrap_or(0)
        .max(0);
    let sum = i128::from(input)
        .saturating_add(i128::from(output))
        .saturating_add(i128::from(thoughts));
    tokens_from_sum(sum)
}

fn tokens_from_sum(sum: i128) -> Option<i64> {
    if sum <= 0 {
        return None;
    }
    Some(i64::try_from(sum).unwrap_or(i64::MAX))
}

fn num_i64(value: Option<&Value>) -> Option<i64> {
    value.and_then(Value::as_i64)
}

pub(super) fn decimal_cost(val: &Value, pointers: &[&str]) -> Option<EventCost> {
    for pointer in pointers {
        let Some(node) = val.pointer(pointer) else {
            continue;
        };
        let raw = match node {
            Value::String(text) => text.trim().to_owned(),
            Value::Number(number) => number.to_string(),
            _ => continue,
        };
        if raw.is_empty() {
            continue;
        }
        return Some(EventCost {
            currency: "USD".to_owned(),
            input: CostInput::Decimal(raw),
        });
    }
    None
}

pub(super) fn minor_cost(val: &Value) -> Option<EventCost> {
    let minor = num_i64(val.get("cost_minor"))?;
    if minor < 0 {
        return None;
    }
    let currency = val
        .get("currency")
        .and_then(Value::as_str)
        .unwrap_or("USD")
        .trim();
    if currency.is_empty() {
        return None;
    }
    Some(EventCost {
        currency: currency.to_owned(),
        input: CostInput::Minor(minor),
    })
}
