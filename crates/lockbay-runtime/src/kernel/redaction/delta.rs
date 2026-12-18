use super::text::redact_text;
use lockbay_core::TranscriptKind;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

static INTRODUCER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:bearer|lbp_|(?:ticket|token|api[_-]?key|password|secret)\s*[:=])\s*$")
        .unwrap_or_else(|_| unreachable!())
});

/// Stateful filter for credentials split across adjacent streaming text deltas.
#[derive(Default)]
pub(crate) struct DeltaRedactor {
    in_value: bool,
}

impl DeltaRedactor {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn sanitize_text(&mut self, raw: &str) -> String {
        if raw.is_empty() {
            return String::new();
        }
        let mut out = String::new();
        let mut rest = raw;
        if self.in_value {
            let end = rest.find(|c: char| c.is_whitespace()).unwrap_or(rest.len());
            out.push_str("[REDACTED]");
            if end == rest.len() {
                return out;
            }
            rest = &rest[end..];
            self.in_value = false;
        }
        let cleaned = redact_text(rest);
        if INTRODUCER.is_match(&cleaned) {
            self.in_value = true;
        }
        out.push_str(&cleaned);
        out
    }

    /// Sanitize text-like leaves of a projected JSON value with cross-delta credential state.
    pub(crate) fn sanitize_json_text_keys(&mut self, value: &mut Value) {
        match value {
            Value::Array(items) => {
                for item in items {
                    self.sanitize_json_text_keys(item);
                }
            }
            Value::Object(map) => {
                for (key, item) in map.iter_mut() {
                    if matches!(key.as_str(), "text" | "thinking")
                        && let Value::String(text) = item
                    {
                        *text = self.sanitize_text(text);
                    } else {
                        self.sanitize_json_text_keys(item);
                    }
                }
            }
            _ => {}
        }
    }

    /// Sanitize a projected transcript payload with cross-delta credential state.
    pub(crate) fn sanitize_payload(&mut self, kind: TranscriptKind, payload_json: &str) -> String {
        if !matches!(kind, TranscriptKind::Text | TranscriptKind::Thinking) {
            return payload_json.to_owned();
        }
        let Ok(mut value) = serde_json::from_str::<Value>(payload_json) else {
            return payload_json.to_owned();
        };
        let Some(map) = value.as_object_mut() else {
            return payload_json.to_owned();
        };
        let key = if kind == TranscriptKind::Thinking && map.contains_key("thinking") {
            "thinking"
        } else {
            "text"
        };
        if let Some(raw) = map.get(key).and_then(Value::as_str).map(str::to_owned) {
            let safe = self.sanitize_text(&raw);
            map.insert(key.to_owned(), Value::String(safe));
        }
        if let Some(raw) = map.get("text").and_then(Value::as_str).map(str::to_owned)
            && key != "text"
        {
            let safe = self.sanitize_text(&raw);
            map.insert("text".to_owned(), Value::String(safe));
        }
        value.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_bearer_value_split_across_deltas() {
        let mut delta = DeltaRedactor::new();
        let first = delta.sanitize_text("Bearer ");
        let second = delta.sanitize_text("DELTA_A rest");
        assert!(!first.contains("DELTA_A"));
        assert!(!second.contains("DELTA_A"), "{second}");
        assert!(second.contains("[REDACTED]"), "{second}");
        let third = delta.sanitize_text(" /home/user/.ssh/KEY_A");
        assert!(!third.contains("KEY_A"), "{third}");
    }
}
