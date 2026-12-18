use super::{
    usage_flow::{
        ClaudeMessageInput, ClaudeResultInput, Settlement, handle_claude_message,
        handle_claude_result, settle_event,
    },
    usage_parse::{ParsedEvent, parse_event_scoped},
    usage_state::{clear_state, peek_state, with_state},
};
use lockbay_core::{GoalId, ProcessId};
use lockbay_store::Blackboard;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;

/// Parse one projected stdout line, merge token/cost into a single idempotent admit/settle request.
pub(crate) fn ingest_stdout_usage(
    db: &Path,
    goal_id: &GoalId,
    proc_id: &ProcessId,
    exec_id: &str,
    line: &str,
) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return false;
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return false;
    };
    let scope = format!(
        "goal={};proc={};exec={exec_id}",
        goal_id.as_str(),
        proc_id.as_str()
    );
    let Some(event) = parse_event_scoped(&val, Some(&scope)) else {
        return false;
    };
    let Ok(mut board) = Blackboard::new(db) else {
        return false;
    };
    with_state(db, proc_id, |state| match event {
        ParsedEvent::Immediate { key, tokens, cost } => settle_event(
            &mut board,
            state,
            goal_id,
            proc_id,
            Settlement { key, tokens, cost },
        ),
        ParsedEvent::ClaudeMessage { key, tokens, cost } => handle_claude_message(
            &mut board,
            state,
            goal_id,
            proc_id,
            ClaudeMessageInput { key, tokens, cost },
        ),
        ParsedEvent::ClaudeResult { key, tokens, cost } => handle_claude_result(
            &mut board,
            state,
            goal_id,
            proc_id,
            ClaudeResultInput { key, tokens, cost },
        ),
    })
}

/// Flush deferred Claude token totals on abnormal exit/turn close as a visible missing-cost gap.
#[allow(dead_code)]
pub(crate) fn flush_pending_usage(db: &Path, goal_id: &GoalId, proc_id: &ProcessId) -> bool {
    let Ok(mut board) = Blackboard::new(db) else {
        return false;
    };
    with_state(db, proc_id, |state| {
        let pending = std::mem::take(&mut state.pending_tokens);
        state.claude_tokens_settled = false;
        if pending <= 0 {
            return false;
        }
        state.flush_seq = state.flush_seq.wrapping_add(1);
        let mut hasher = Sha256::new();
        hasher.update(proc_id.as_str().as_bytes());
        hasher.update([0]);
        hasher.update(state.flush_seq.to_string().as_bytes());
        let digest = format!("{:x}", hasher.finalize());
        let short = digest.get(..32).unwrap_or(digest.as_str());
        let key = format!("lb1:claude-flush:{short}");
        settle_event(
            &mut board,
            state,
            goal_id,
            proc_id,
            Settlement {
                key,
                tokens: Some(pending),
                cost: None,
            },
        )
    })
}

/// Drop per-process accumulator state after reap/finalize (wiring hook for closure).
#[allow(dead_code)]
pub(crate) fn clear_process_usage_state(db: &Path, proc_id: &ProcessId) {
    clear_state(db, proc_id);
}

/// 读取内存中尚未随终端 result 结算的 Claude token，供预算检查计入。
pub(crate) fn pending_tokens(db: &Path, proc_id: &ProcessId) -> i64 {
    peek_state(db, proc_id, |state| state.pending_tokens.max(0)).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lockbay_core::{
        CapMask, ContextMode, GoalId, IsolationMode, PermissionMode, ProcessId, ProcessKind,
    };
    use lockbay_store::{
        Blackboard, NewGoal, NewProcess,
        usage::{Charge, Limits},
    };
    use std::path::{Path, PathBuf};
    use tempfile::TempDir;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    struct Harness {
        _dir: TempDir,
        db: PathBuf,
        goal_id: GoalId,
        proc_id: ProcessId,
    }

    fn setup(limits: Limits) -> Result<Harness, Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("board.db");
        let goal_id: GoalId = "goal-1".parse()?;
        let proc_id: ProcessId = "proc-root".parse()?;
        let mut board = Blackboard::new(&db)?;
        board.create_goal(&NewGoal {
            goal_id: goal_id.clone(),
            workspace_id: "ws-1".into(),
            title: "Usage".into(),
            prompt: "prompt".into(),
            permission_mode: PermissionMode::Auto,
            isolation_mode: IsolationMode::Worktree,
            model_name: None,
            reasoning_effort: None,
            reference_dirs: vec![],
            usage_limits: limits,
        })?;
        board.create_process(&NewProcess {
            process_id: proc_id.clone(),
            goal_id: goal_id.clone(),
            parent_id: None,
            kind: ProcessKind::Root,
            isolation_mode: IsolationMode::Worktree,
            context_mode: ContextMode::Persistent,
            cap_mask: CapMask::for_kind(ProcessKind::Root),
            depth: 0,
            generation: 1,
            preset_id: "claude".into(),
            model_name: None,
            reasoning_effort: None,
            worktree_path: None,
        })?;
        Ok(Harness {
            _dir: dir,
            db,
            goal_id,
            proc_id,
        })
    }

    fn usage(
        db: &Path,
        goal_id: &GoalId,
    ) -> Result<lockbay_store::usage::Usage, Box<dyn std::error::Error>> {
        Ok(Blackboard::new(db)?.goal_usage(goal_id)?)
    }

    fn ingest(h: &Harness, line: &str) -> bool {
        ingest_exec(h, "exec-a", line)
    }

    fn ingest_exec(h: &Harness, exec_id: &str, line: &str) -> bool {
        ingest_stdout_usage(&h.db, &h.goal_id, &h.proc_id, exec_id, line)
    }

    #[test]
    fn claude_fixture_merges_tokens_and_cost_with_stable_idempotency() -> TestResult {
        let h = setup(Limits {
            tokens: Some(1000),
            cost: Some(Charge {
                currency: "USD".into(),
                minor: 1000,
            }),
        })?;
        let assistant = r#"{"type":"assistant","session_id":"s1","message":{"id":"msg_1","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":1,"cache_read_input_tokens":3}}}"#;
        let result = r#"{"type":"result","subtype":"success","session_id":"s1","total_cost_usd":0.0125,"usage":{"input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":1,"cache_read_input_tokens":3}}"#;

        // With a cost limit configured, Claude message tokens defer until the terminal
        // result so tokens and total_cost_usd merge into one admit/settle request.
        assert!(ingest(&h, assistant));
        let deferred = usage(&h.db, &h.goal_id)?;
        assert_eq!(deferred.requests, 0);
        assert_eq!(deferred.tokens, None);
        assert!(
            !ingest(&h, assistant),
            "replayed message must not accumulate twice"
        );

        assert!(ingest(&h, result));
        let settled = usage(&h.db, &h.goal_id)?;
        assert_eq!(settled.requests, 1);
        assert_eq!(
            settled.tokens,
            Some(16),
            "cache buckets are additive for Claude"
        );
        assert_eq!(settled.costs.get("USD"), Some(&1));
        assert_eq!(settled.missing_tokens, 0);
        assert_eq!(settled.missing_cost, 0);
        assert!(!settled.pending() && !settled.exhausted());

        // Replay is rejected both from memory and after state loss via the store key.
        assert!(!ingest(&h, result));
        clear_process_usage_state(&h.db, &h.proc_id);
        assert!(!ingest(&h, result));
        let after = usage(&h.db, &h.goal_id)?;
        assert_eq!(after.requests, 1);
        assert_eq!(after.tokens, Some(16));
        assert_eq!(after.costs.get("USD"), Some(&1));
        Ok(())
    }

    #[test]
    fn codex_and_gemini_fixtures_keep_unknown_cost_missing_without_fabrication() -> TestResult {
        let h = setup(Limits {
            tokens: Some(1000),
            cost: None,
        })?;
        let codex = r#"{"type":"turn.completed","turn_id":"t-1","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":20}}"#;
        assert!(ingest(&h, codex));
        let after_codex = usage(&h.db, &h.goal_id)?;
        assert_eq!(
            after_codex.tokens,
            Some(120),
            "cached_input_tokens is a subset"
        );
        assert!(after_codex.costs.is_empty(), "cost must not be fabricated");
        assert_eq!(after_codex.missing_cost, 1);
        assert!(!after_codex.pending(), "no cost limit configured");

        assert!(!ingest(&h, codex), "replay must not double charge");
        let gemini = r#"{"type":"result","session_id":"g-1","stats":{"input_tokens":10,"output_tokens":5,"cached_tokens":4,"thoughts_tokens":5}}"#;
        assert!(ingest(&h, gemini));
        let after_gemini = usage(&h.db, &h.goal_id)?;
        assert_eq!(after_gemini.requests, 2);
        assert_eq!(after_gemini.tokens, Some(140));
        assert_eq!(after_gemini.missing_cost, 2);
        assert!(after_gemini.costs.is_empty());
        Ok(())
    }

    #[test]
    fn usd_decimal_rounding_and_tiny_amount_accumulation_are_exact() -> TestResult {
        let h = setup(Limits {
            tokens: None,
            cost: Some(Charge {
                currency: "USD".into(),
                minor: 10_000,
            }),
        })?;
        for (idx, cents) in ["0.004", "0.004", "0.004"].iter().enumerate() {
            let line = format!(r#"{{"type":"result","uuid":"u{idx}","total_cost_usd":{cents}}}"#);
            assert!(ingest(&h, &line));
        }
        let tiny = usage(&h.db, &h.goal_id)?;
        assert_eq!(
            tiny.costs.get("USD"),
            Some(&1),
            "0.012 USD rounds to 1 minor"
        );
        assert_eq!(tiny.requests, 3);
        // Replay of a tiny-cost event must not advance the residual/ledger twice.
        assert!(!ingest(
            &h,
            r#"{"type":"result","uuid":"u1","total_cost_usd":0.004}"#
        ));
        assert_eq!(usage(&h.db, &h.goal_id)?.costs.get("USD"), Some(&1));

        let h2 = setup(Limits {
            tokens: None,
            cost: Some(Charge {
                currency: "USD".into(),
                minor: 10_000,
            }),
        })?;
        assert!(ingest(
            &h2,
            r#"{"type":"result","uuid":"big","total_cost_usd":1.235}"#
        ));
        assert_eq!(usage(&h2.db, &h2.goal_id)?.costs.get("USD"), Some(&124));
        Ok(())
    }

    #[test]
    fn currency_mismatch_and_missing_cost_stay_visible_and_block_continuation() -> TestResult {
        let h = setup(Limits {
            tokens: Some(1000),
            cost: Some(Charge {
                currency: "USD".into(),
                minor: 100,
            }),
        })?;
        let mismatched =
            r#"{"type":"usage","request_id":"r1","tokens":10,"cost_minor":5,"currency":"EUR"}"#;
        assert!(ingest(&h, mismatched));
        let gap = usage(&h.db, &h.goal_id)?;
        assert_eq!(gap.tokens, Some(10));
        assert_eq!(gap.missing_cost, 1);
        assert!(
            gap.costs.is_empty(),
            "mismatched currency must not be charged"
        );
        assert!(gap.pending(), "settlement gap must be explicit");

        let followup = r#"{"type":"usage","request_id":"r2","tokens":5}"#;
        assert!(!ingest(&h, followup));
        let blocked = usage(&h.db, &h.goal_id)?;
        assert_eq!(blocked.requests, 1);
        assert_eq!(blocked.tokens, Some(10));
        Ok(())
    }

    #[test]
    fn over_budget_settlement_blocks_followup_and_flush_reports_gap() -> TestResult {
        let h = setup(Limits {
            tokens: Some(100),
            cost: None,
        })?;
        assert!(ingest(
            &h,
            r#"{"type":"usage","request_id":"big","tokens":150}"#
        ));
        let exhausted = usage(&h.db, &h.goal_id)?;
        assert_eq!(exhausted.tokens, Some(150));
        assert!(exhausted.exhausted());
        assert!(!ingest(
            &h,
            r#"{"type":"usage","request_id":"next","tokens":5}"#
        ));
        let after = usage(&h.db, &h.goal_id)?;
        assert_eq!(after.requests, 1);
        assert_eq!(after.tokens, Some(150));

        // Deferred Claude tokens flushed on abnormal exit produce a visible cost gap.
        let h2 = setup(Limits {
            tokens: Some(1000),
            cost: Some(Charge {
                currency: "USD".into(),
                minor: 100,
            }),
        })?;
        let assistant = r#"{"type":"assistant","message":{"id":"msg_x","content":[{"type":"text","text":"partial"}],"usage":{"input_tokens":30,"output_tokens":20}}}"#;
        assert!(ingest(&h2, assistant));
        assert_eq!(usage(&h2.db, &h2.goal_id)?.requests, 0);
        assert!(flush_pending_usage(&h2.db, &h2.goal_id, &h2.proc_id));
        let flushed = usage(&h2.db, &h2.goal_id)?;
        assert_eq!(flushed.tokens, Some(50));
        assert_eq!(flushed.missing_cost, 1);
        assert!(flushed.pending());
        assert!(!flush_pending_usage(&h2.db, &h2.goal_id, &h2.proc_id));
        assert!(!ingest(
            &h2,
            r#"{"type":"usage","request_id":"after","tokens":1}"#
        ));
        Ok(())
    }

    #[test]
    fn no_id_terminal_usage_is_scoped_per_execution_and_goal() -> TestResult {
        let h = setup(Limits {
            tokens: None,
            cost: Some(Charge {
                currency: "USD".into(),
                minor: 10_000,
            }),
        })?;
        let result = r#"{"type":"result","subtype":"success","total_cost_usd":0.015,"usage":{"input_tokens":8,"output_tokens":2}}"#;
        assert!(ingest_exec(&h, "exec-1", result));
        assert!(
            !ingest_exec(&h, "exec-1", result),
            "replay inside one execution must not double count"
        );
        let first = usage(&h.db, &h.goal_id)?;
        assert_eq!(first.requests, 1);
        assert_eq!(first.tokens, Some(10));
        assert_eq!(first.costs.get("USD"), Some(&2));
        assert_eq!(first.missing_cost, 0);

        // A new execution with identical content settles separately.
        assert!(ingest_exec(&h, "exec-2", result));
        let second = usage(&h.db, &h.goal_id)?;
        assert_eq!(second.requests, 2);
        assert_eq!(second.tokens, Some(20));
        assert_eq!(second.costs.get("USD"), Some(&3));

        // Another goal with the same content and execution counter also settles separately.
        let goal_b: GoalId = "goal-2".parse()?;
        let proc_b: ProcessId = "proc-b".parse()?;
        let mut board = Blackboard::new(&h.db)?;
        board.create_goal(&NewGoal {
            goal_id: goal_b.clone(),
            workspace_id: "ws-1".into(),
            title: "Second".into(),
            prompt: "prompt".into(),
            permission_mode: PermissionMode::Auto,
            isolation_mode: IsolationMode::Worktree,
            model_name: None,
            reasoning_effort: None,
            reference_dirs: vec![],
            usage_limits: Limits::default(),
        })?;
        board.create_process(&NewProcess {
            process_id: proc_b.clone(),
            goal_id: goal_b.clone(),
            parent_id: None,
            kind: ProcessKind::Root,
            isolation_mode: IsolationMode::Worktree,
            context_mode: ContextMode::Persistent,
            cap_mask: CapMask::for_kind(ProcessKind::Root),
            depth: 0,
            generation: 1,
            preset_id: "claude".into(),
            model_name: None,
            reasoning_effort: None,
            worktree_path: None,
        })?;
        assert!(ingest_stdout_usage(
            &h.db, &goal_b, &proc_b, "exec-1", result
        ));
        let other = usage(&h.db, &goal_b)?;
        assert_eq!(other.requests, 1);
        assert_eq!(other.tokens, Some(10));
        Ok(())
    }

    #[test]
    fn claude_tokens_and_result_cost_merge_without_cost_limit() -> TestResult {
        let h = setup(Limits {
            tokens: Some(10_000),
            cost: None,
        })?;
        let assistant = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":8,"output_tokens":2}}}"#;
        let result = r#"{"type":"result","subtype":"success","total_cost_usd":0.015,"usage":{"input_tokens":8,"output_tokens":2}}"#;
        assert!(ingest_exec(&h, "exec-1", assistant));
        assert!(!ingest_exec(&h, "exec-1", assistant));
        let deferred = usage(&h.db, &h.goal_id)?;
        assert_eq!(deferred.requests, 0);
        assert_eq!(deferred.tokens, None);
        assert!(ingest_exec(&h, "exec-1", result));
        assert!(!ingest_exec(&h, "exec-1", result));
        let merged = usage(&h.db, &h.goal_id)?;
        assert_eq!(merged.requests, 1, "{merged:?}");
        assert_eq!(merged.tokens, Some(10));
        assert_eq!(merged.costs.get("USD"), Some(&2));
        assert_eq!(merged.missing_cost, 0);
        assert_eq!(merged.missing_tokens, 0);
        Ok(())
    }

    #[test]
    fn pending_tokens_count_toward_budget_checks_and_still_merge_once() -> TestResult {
        let h = setup(Limits {
            tokens: Some(5),
            cost: None,
        })?;
        let assistant = r#"{"type":"assistant","message":{"id":"first","content":[{"type":"text","text":"over"}],"usage":{"input_tokens":8,"output_tokens":2}}}"#;
        assert!(ingest(&h, assistant));
        let deferred = usage(&h.db, &h.goal_id)?;
        assert_eq!(deferred.requests, 0);
        assert_eq!(deferred.tokens, None);
        assert_eq!(super::pending_tokens(&h.db, &h.proc_id), 10);
        assert!(super::super::usage_exhausted_with_pending(
            &deferred,
            super::pending_tokens(&h.db, &h.proc_id)
        ));
        assert!(super::super::goal_exhausted_with_pending(
            &h.db, &h.goal_id, &h.proc_id
        ));

        let under = setup(Limits {
            tokens: Some(100),
            cost: None,
        })?;
        assert!(ingest(&under, assistant));
        let deferred = usage(&under.db, &under.goal_id)?;
        assert_eq!(deferred.requests, 0);
        assert_eq!(super::pending_tokens(&under.db, &under.proc_id), 10);
        assert!(!super::super::goal_exhausted_with_pending(
            &under.db,
            &under.goal_id,
            &under.proc_id
        ));
        let result = r#"{"type":"result","subtype":"success","total_cost_usd":0.015}"#;
        assert!(ingest(&under, result));
        let merged = usage(&under.db, &under.goal_id)?;
        assert_eq!(merged.requests, 1);
        assert_eq!(merged.tokens, Some(10));
        assert_eq!(merged.missing_cost, 0);
        assert_eq!(super::pending_tokens(&under.db, &under.proc_id), 0);
        Ok(())
    }

    #[test]
    fn budget_tracker_exec_clock_bookkeeping_still_works() -> TestResult {
        let tracker = super::super::BudgetTracker::default();
        let gid: GoalId = "goal-ms".parse()?;
        tracker.set_goal_exec_limit(gid.clone(), Some(250));
        assert_eq!(tracker.goal_exec_limit(&gid), Some(250));
        tracker.add_retired_ms(&gid, 40);
        tracker.add_retired_ms(&gid, 60);
        assert_eq!(tracker.retired_ms(&gid), 100);
        tracker.clear_goal(&gid);
        assert_eq!(tracker.goal_exec_limit(&gid), None);
        assert_eq!(tracker.retired_ms(&gid), 0);
        Ok(())
    }
}
