use super::{root_guard::RootConfig, wire::GoalView};
use lockbay_core::{GoalId, GoalState, ProcessId};
use lockbay_store::{Blackboard, GoalRecord, agent_sessions::NewAgentSessionMeta};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

static LAST_SESSIONS: LazyLock<Mutex<HashMap<(PathBuf, String), String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 首次创建 Goal 时写入会话元数据与历史配置，后续交接不覆盖已有的来源/幂等字段。
pub(super) fn ensure_creation_meta(
    db: &Path,
    goal_id: &GoalId,
    process_id: &ProcessId,
    cfg: &RootConfig,
) {
    let Ok(mut board) = Blackboard::new(db) else {
        return;
    };
    if board
        .get_agent_session_meta(goal_id)
        .is_ok_and(|meta| meta.is_some())
    {
        return;
    }
    let _ = board.upsert_agent_session_meta(&NewAgentSessionMeta {
        goal_id: goal_id.clone(),
        process_id: Some(process_id.to_string()),
        source_goal_id: None,
        provider_session_id: None,
        failure_reason: None,
        confirmed_seq: 0,
        idempotency_key: None,
        resumable: true,
        max_turns: Some(cfg.max_turns),
        context_threshold_pct: Some(cfg.context_threshold_pct),
        max_exec_ms: cfg.max_exec_ms,
    });
}

/// 记录终态失败原因与可恢复资格，保留来源、幂等键、Provider 会话与历史配置。
pub(super) fn mark_failure(db: &Path, goal_id: &GoalId, reason: &str, resumable: bool) {
    let Ok(mut board) = Blackboard::new(db) else {
        return;
    };
    let existing = board.get_agent_session_meta(goal_id).ok().flatten();
    let latest_seq = board.latest_transcript_seq(goal_id).unwrap_or(0).max(0);
    let meta = match existing {
        Some(meta) => NewAgentSessionMeta {
            goal_id: goal_id.clone(),
            process_id: meta.process_id,
            source_goal_id: meta.source_goal_id,
            provider_session_id: meta.provider_session_id,
            failure_reason: Some(reason.to_owned()),
            confirmed_seq: meta.confirmed_seq.max(latest_seq),
            idempotency_key: meta.idempotency_key,
            resumable,
            max_turns: meta.max_turns,
            context_threshold_pct: meta.context_threshold_pct,
            max_exec_ms: meta.max_exec_ms,
        },
        None => NewAgentSessionMeta {
            goal_id: goal_id.clone(),
            process_id: None,
            source_goal_id: None,
            provider_session_id: None,
            failure_reason: Some(reason.to_owned()),
            confirmed_seq: latest_seq,
            idempotency_key: None,
            resumable,
            max_turns: None,
            context_threshold_pct: None,
            max_exec_ms: None,
        },
    };
    let _ = board.upsert_agent_session_meta(&meta);
}

/// 创建/恢复启动失败时回滚 Goal 为 FAILED 并标记不可恢复的启动失败。
pub(super) fn fail_goal_rollback(db: &Path, goal_id: &GoalId) {
    if let Ok(mut board) = Blackboard::new(db) {
        let _ = board.update_goal_state(goal_id, GoalState::Failed);
    }
    mark_failure(db, goal_id, "spawn_failed", false);
}

/// 读取已捕获的 Provider 原生会话 ID（仅内部映射使用，绝不暴露给前端）。
pub(super) fn provider_session_for(db: &Path, goal_id: &GoalId) -> Option<String> {
    let board = Blackboard::new(db).ok()?;
    board
        .get_agent_session_meta(goal_id)
        .ok()
        .flatten()?
        .provider_session_id
}

fn parse_session_id(raw_line: &str) -> Option<String> {
    let trimmed = raw_line.trim();
    if !trimmed.starts_with('{')
        || (!trimmed.contains("\"session_id\"") && !trimmed.contains("\"thread_id\""))
    {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    for key in ["session_id", "thread_id"] {
        let Some(raw) = value.get(key).and_then(serde_json::Value::as_str) else {
            continue;
        };
        let valid = !raw.is_empty()
            && raw.len() <= 128
            && !raw.starts_with('-')
            && raw
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
        if valid {
            return Some(raw.to_owned());
        }
    }
    None
}

fn persist_provider_session(db: &Path, goal_id: &GoalId, session_id: &str) -> Option<()> {
    let mut board = Blackboard::new(db).ok()?;
    let existing = board.get_agent_session_meta(goal_id).ok().flatten();
    let latest = board.latest_transcript_seq(goal_id).unwrap_or(0).max(0);
    let meta = match existing {
        Some(meta) => NewAgentSessionMeta {
            goal_id: goal_id.clone(),
            process_id: meta.process_id,
            source_goal_id: meta.source_goal_id,
            provider_session_id: Some(session_id.to_owned()),
            failure_reason: meta.failure_reason,
            confirmed_seq: meta.confirmed_seq.max(latest),
            idempotency_key: meta.idempotency_key,
            resumable: meta.resumable,
            max_turns: meta.max_turns,
            context_threshold_pct: meta.context_threshold_pct,
            max_exec_ms: meta.max_exec_ms,
        },
        None => NewAgentSessionMeta {
            goal_id: goal_id.clone(),
            process_id: None,
            source_goal_id: None,
            provider_session_id: Some(session_id.to_owned()),
            failure_reason: None,
            confirmed_seq: latest,
            idempotency_key: None,
            resumable: true,
            max_turns: None,
            context_threshold_pct: None,
            max_exec_ms: None,
        },
    };
    board.upsert_agent_session_meta(&meta).ok().map(|_| ())
}

/// 从 Provider stdout 原始行捕获 `session_id`/`thread_id` 并持久化（同值去重，避免逐行写库）。
pub(super) fn capture_provider_session(db: &Path, goal_id: &GoalId, raw_line: &str) {
    let Some(session_id) = parse_session_id(raw_line) else {
        return;
    };
    let key = (db.to_path_buf(), goal_id.to_string());
    {
        let cache = LAST_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        if cache.get(&key).is_some_and(|seen| seen == &session_id) {
            return;
        }
    }
    if persist_provider_session(db, goal_id, &session_id).is_some() {
        LAST_SESSIONS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, session_id);
    }
}

/// 推进已确认游标至最新 transcript 序号，保留其余会话元数据。
pub(super) fn refresh_confirmed_seq(db: &Path, goal_id: &GoalId) {
    let Ok(mut board) = Blackboard::new(db) else {
        return;
    };
    let Ok(Some(meta)) = board.get_agent_session_meta(goal_id) else {
        return;
    };
    let latest = board.latest_transcript_seq(goal_id).unwrap_or(0).max(0);
    if latest <= meta.confirmed_seq {
        return;
    }
    let _ = board.upsert_agent_session_meta(&NewAgentSessionMeta {
        goal_id: meta.goal_id,
        process_id: meta.process_id,
        source_goal_id: meta.source_goal_id,
        provider_session_id: meta.provider_session_id,
        failure_reason: meta.failure_reason,
        confirmed_seq: latest,
        idempotency_key: meta.idempotency_key,
        resumable: meta.resumable,
        max_turns: meta.max_turns,
        context_threshold_pct: meta.context_threshold_pct,
        max_exec_ms: meta.max_exec_ms,
    });
}

pub(super) fn denied_failure(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.contains("cancel")
        || lower.contains("budget")
        || lower.contains("exhaust")
        || lower.contains("permission")
        || lower.contains("forbidden")
        || lower.contains("policy")
        || lower.contains("read-only")
        || lower.contains("read_only")
        || lower.contains("not_resumable")
}

/// 从会话元数据仅投影只读的关联/恢复字段，绝不暴露 Provider 会话 ID。
pub(super) fn goal_view_with_meta(
    board: &Blackboard,
    rec: GoalRecord,
    root_process_id: Option<String>,
) -> GoalView {
    let meta = board.get_agent_session_meta(&rec.goal_id).ok().flatten();
    GoalView::from_record_with_meta(rec, root_process_id, meta.as_ref())
}

/// 从数据库读取最新 Goal 记录并按持久化元数据投影；读取失败时回退已持有记录。
pub(super) fn goal_view_with_meta_db(
    db: &Path,
    fallback: GoalRecord,
    root_process_id: Option<String>,
) -> GoalView {
    if let Ok(board) = Blackboard::new(db)
        && let Ok(Some(rec)) = board.get_goal(&fallback.goal_id)
    {
        return goal_view_with_meta(&board, rec, root_process_id);
    }
    GoalView::from_record(fallback, root_process_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lockbay_store::usage::Limits;
    use tempfile::tempdir;

    #[test]
    fn parses_only_safe_session_ids() {
        assert_eq!(
            parse_session_id(r#"{"type":"system","session_id":"abc-123_x.y"}"#),
            Some("abc-123_x.y".into())
        );
        assert_eq!(
            parse_session_id(r#"{"type":"thread.started","thread_id":"th-1"}"#),
            Some("th-1".into())
        );
        assert_eq!(parse_session_id(r#"{"type":"result"}"#), None);
        assert_eq!(parse_session_id(r#"{"session_id":"--flag"}"#), None);
        assert_eq!(parse_session_id(r#"{"session_id":"a b"}"#), None);
    }

    #[test]
    fn capture_persists_provider_session_and_confirmed_seq()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = tempdir()?;
        let db = tmp.path().join("board.db");
        let mut board = Blackboard::new(&db)?;
        let gid: GoalId = "goal-session002".parse().map_err(std::io::Error::other)?;
        board.create_goal(&lockbay_store::NewGoal {
            goal_id: gid.clone(),
            workspace_id: "ws-0123456789ab".into(),
            title: "t".into(),
            prompt: "p".into(),
            permission_mode: lockbay_core::PermissionMode::Auto,
            isolation_mode: lockbay_core::IsolationMode::SharedReadWrite,
            model_name: None,
            reasoning_effort: None,
            reference_dirs: Vec::new(),
            usage_limits: Limits::default(),
        })?;
        let proc_id: lockbay_core::ProcessId =
            "proc-session001".parse().map_err(std::io::Error::other)?;
        board.create_process(&lockbay_store::NewProcess {
            process_id: proc_id.clone(),
            goal_id: gid.clone(),
            parent_id: None,
            kind: lockbay_core::ProcessKind::Root,
            isolation_mode: lockbay_core::IsolationMode::SharedReadWrite,
            context_mode: lockbay_core::ContextMode::Persistent,
            cap_mask: lockbay_core::CapMask::for_kind(lockbay_core::ProcessKind::Root),
            depth: 0,
            generation: 1,
            preset_id: "claude".into(),
            model_name: None,
            reasoning_effort: None,
            worktree_path: None,
        })?;
        board.upsert_agent_session_meta(&NewAgentSessionMeta {
            goal_id: gid.clone(),
            process_id: Some("proc-session001".into()),
            source_goal_id: None,
            provider_session_id: None,
            failure_reason: None,
            confirmed_seq: 0,
            idempotency_key: None,
            resumable: true,
            max_turns: Some(5),
            context_threshold_pct: Some(80),
            max_exec_ms: None,
        })?;
        capture_provider_session(&db, &gid, r#"{"type":"system","session_id":"sess-42"}"#);
        let meta = board
            .get_agent_session_meta(&gid)?
            .unwrap_or_else(|| unreachable!());
        assert_eq!(meta.provider_session_id.as_deref(), Some("sess-42"));
        assert_eq!(provider_session_for(&db, &gid).as_deref(), Some("sess-42"));
        board.append_transcript(&lockbay_store::NewTranscriptEvent {
            goal_id: gid.clone(),
            process_id: proc_id,
            kind: lockbay_core::TranscriptKind::Text,
            payload_json: r#"{"text":"hi"}"#.into(),
        })?;
        refresh_confirmed_seq(&db, &gid);
        let meta = board
            .get_agent_session_meta(&gid)?
            .unwrap_or_else(|| unreachable!());
        assert_eq!(meta.confirmed_seq, 1);
        assert_eq!(meta.provider_session_id.as_deref(), Some("sess-42"));
        Ok(())
    }
}
