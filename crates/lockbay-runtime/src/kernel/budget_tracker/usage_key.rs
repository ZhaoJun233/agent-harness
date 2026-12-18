use serde_json::Value;
use sha2::{Digest, Sha256};

fn collect_ids(val: &Value) -> (Vec<String>, bool) {
    let mut ids = Vec::new();
    let mut explicit = false;
    for (label, pointer, is_explicit) in [
        ("session", "/session_id", false),
        ("thread", "/thread_id", false),
        ("turn", "/turn_id", false),
        ("message", "/message/id", false),
        ("item", "/item/id", false),
        ("uuid", "/uuid", true),
        ("request", "/request_id", true),
        ("response", "/response_id", true),
        ("id", "/id", true),
    ] {
        if let Some(id) = val.pointer(pointer).and_then(Value::as_str)
            && !id.is_empty()
        {
            ids.push(format!("{label}={id}"));
            explicit |= is_explicit;
        }
    }
    (ids, explicit)
}

/// Stable namespace idempotency key (ASCII graphic, well under the store's 128-byte limit).
/// Without an explicit request-level id the key is scoped to the current execution so
/// replays inside one execution dedup while distinct turns/goals settle separately.
pub(super) fn event_key(
    namespace: &str,
    val: &Value,
    payload: &[&str],
    exec_scope: Option<&str>,
) -> String {
    let (ids, explicit) = collect_ids(val);
    let mut hasher = Sha256::new();
    hasher.update(namespace.as_bytes());
    hasher.update([0]);
    for id in &ids {
        hasher.update(id.as_bytes());
        hasher.update([0]);
    }
    for part in payload {
        hasher.update(part.as_bytes());
        hasher.update([0]);
    }
    if !explicit && let Some(scope) = exec_scope {
        hasher.update(b"exec");
        hasher.update([0]);
        hasher.update(scope.as_bytes());
        hasher.update([0]);
    }
    let digest = format!("{:x}", hasher.finalize());
    let short = digest.get(..32).unwrap_or(digest.as_str());
    format!("lb1:{namespace}:{short}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exec_scope_separates_no_id_events_but_keeps_explicit_ids_global() {
        let no_id = json!({"type":"result","total_cost_usd":0.004,"usage":{"total_tokens":10}});
        let scoped_a = event_key("claude-result", &no_id, &["result"], Some("a"));
        let scoped_b = event_key("claude-result", &no_id, &["result"], Some("b"));
        assert_ne!(scoped_a, scoped_b);
        assert_eq!(
            scoped_a,
            event_key("claude-result", &no_id, &["result"], Some("a"))
        );
        let explicit = json!({"type":"result","uuid":"u1","total_cost_usd":0.004});
        assert_eq!(
            event_key("claude-result", &explicit, &["result"], Some("a")),
            event_key("claude-result", &explicit, &["result"], Some("b"))
        );
        assert!(scoped_a.len() <= 128 && scoped_a.bytes().all(|b| b.is_ascii_graphic()));
    }
}
