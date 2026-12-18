use lockbay_core::TranscriptKind;

pub(super) const GLOBAL_SAFE: &[&str] = &[
    "type",
    "subtype",
    "event",
    "status",
    "reason",
    "note",
    "category",
    "truncated",
    "summary",
    "exit_code",
    "cost_usd",
    "total_cost_usd",
    "duration_ms",
    "duration_api_ms",
    "num_turns",
    "tokens",
    "max_tokens",
    "turns_completed",
    "turn_index",
    "context_pct",
    "context_usage_pct",
    "usage",
    "stats",
    "raw",
    "is_error",
    "tool_use_id",
    "tool_name",
    "id",
    "index",
    "name",
    "input",
    "args",
    "arguments",
    "command",
    "cmd",
    "output",
    "aggregated_output",
    "content",
    "text",
    "thinking",
    "message",
    "result",
    "role",
    "model",
    "findings",
    "severity",
    "location",
    "snapshot_commit",
    "process_id",
    "goal_id",
    "ask_id",
    "question",
    "answer",
    "escalated_to_user",
    "from_process_id",
    "to_process_id",
    "previous_process_id",
    "target_process_id",
    "reviewer_process_id",
    "verdict_id",
    "skill_id",
    "tool_count",
    "ping_args",
    "kernel_rpc_ok",
    "reaped_status",
    "reaped_state",
    "worker_process_id",
    "merge_commit",
    "conflicts",
    "worktree_removed",
    "from_generation",
    "to_generation",
    "created_at",
    "item",
    "file_diff",
    "diff",
    "changes",
    "path",
    "file",
    "file_path",
    "patch",
    "additions",
    "deletions",
];

pub(super) fn event_type_allowed(raw: &str) -> bool {
    matches!(
        raw,
        "assistant"
            | "user"
            | "stream_event"
            | "content_block_delta"
            | "content_block_stop"
            | "diff"
            | "file_diff"
            | "system"
            | "result"
            | "status"
            | "error"
            | "item.started"
            | "item.updated"
            | "item.completed"
            | "thread.started"
            | "turn.started"
            | "turn.completed"
            | "turn.failed"
            | "thought"
            | "thinking"
            | "message"
            | "tool_use"
            | "function_call"
            | "tool_result"
            | "function_response"
            | "init"
            | "usage"
    )
}

pub(super) fn is_secretish_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase().replace('-', "_");
    if lower == "tokens" || lower.ends_with("_tokens") || lower == "max_tokens" {
        return false;
    }
    [
        "token",
        "secret",
        "password",
        "passwd",
        "api_key",
        "apikey",
        "authorization",
        "cookie",
        "credential",
        "ticket",
        "session_id",
        "thread_id",
        "cwd",
        "prompt",
        "private",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

pub(super) fn token_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower == "tokens" || lower.ends_with("_tokens") || lower == "max_tokens"
}

pub(super) fn safe_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'@'))
}

pub(super) fn kind_allows(kind: TranscriptKind, key: &str) -> bool {
    if !GLOBAL_SAFE.contains(&key) || is_secretish_key(key) {
        return false;
    }
    match kind {
        TranscriptKind::Text | TranscriptKind::Thinking => {
            matches!(key, "text" | "thinking" | "type" | "raw")
        }
        TranscriptKind::Diff => matches!(
            key,
            "type"
                | "path"
                | "file"
                | "file_path"
                | "patch"
                | "diff"
                | "content"
                | "additions"
                | "deletions"
                | "changes"
                | "file_diff"
                | "item"
        ),
        TranscriptKind::ToolCall => matches!(
            key,
            "type"
                | "id"
                | "name"
                | "tool_use_id"
                | "tool_name"
                | "input"
                | "args"
                | "arguments"
                | "command"
                | "cmd"
                | "item"
                | "path"
                | "file"
        ),
        TranscriptKind::ToolResult => matches!(
            key,
            "type"
                | "tool_use_id"
                | "content"
                | "is_error"
                | "exit_code"
                | "output"
                | "aggregated_output"
                | "status"
                | "item"
        ),
        TranscriptKind::Handoff => matches!(
            key,
            "previous_process_id"
                | "from_generation"
                | "to_generation"
                | "reason"
                | "turns_completed"
        ),
        TranscriptKind::Verdict => matches!(
            key,
            "verdict_id"
                | "goal_id"
                | "reviewer_process_id"
                | "target_process_id"
                | "status"
                | "summary"
                | "findings"
                | "snapshot_commit"
                | "created_at"
        ),
        TranscriptKind::Status => true,
    }
}
