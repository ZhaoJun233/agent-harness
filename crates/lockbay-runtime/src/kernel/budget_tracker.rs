use super::service::KernelInner;
use lockbay_core::{GoalId, ProcessId};
use lockbay_store::{Blackboard, usage::Usage};
use std::{collections::HashMap, path::Path, sync::Mutex};

mod usage_decimal;
mod usage_flow;
mod usage_key;
mod usage_parse;
mod usage_session;
mod usage_state;
mod usage_tokens;

pub(super) use usage_session::ingest_stdout_usage;
pub(super) use usage_session::pending_tokens;
#[allow(unused_imports)]
pub(super) use usage_session::{clear_process_usage_state, flush_pending_usage};

#[derive(Default)]
pub(super) struct BudgetTracker {
    goal_exec_limit_ms: Mutex<HashMap<GoalId, u64>>,
    retired_exec_ms: Mutex<HashMap<GoalId, u64>>,
}

impl BudgetTracker {
    pub(super) fn set_goal_exec_limit(&self, goal_id: GoalId, limit_ms: Option<u64>) {
        if let Some(ms) = limit_ms {
            self.goal_exec_limit_ms
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(goal_id, ms);
        }
    }

    pub(super) fn goal_exec_limit(&self, goal_id: &GoalId) -> Option<u64> {
        self.goal_exec_limit_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(goal_id)
            .copied()
    }

    pub(super) fn add_retired_ms(&self, goal_id: &GoalId, ms: u64) {
        let mut guard = self
            .retired_exec_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(goal_id.clone()).or_insert(0);
        *entry = entry.saturating_add(ms);
    }

    pub(super) fn retired_ms(&self, goal_id: &GoalId) -> u64 {
        self.retired_exec_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(goal_id)
            .copied()
            .unwrap_or(0)
    }

    pub(super) fn clear_goal(&self, goal_id: &GoalId) {
        self.goal_exec_limit_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(goal_id);
        self.retired_exec_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(goal_id);
    }
}

pub(super) fn total_goal_exec_ms(inner: &KernelInner, gid: &GoalId) -> u64 {
    let root_arc = inner
        .roots
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(gid)
        .cloned();
    let root_ms = root_arc
        .and_then(|arc| arc.lock().ok().map(|r| r.clock.elapsed_ms()))
        .unwrap_or(0);
    let child_ms: u64 = inner
        .children
        .all_handles()
        .into_iter()
        .filter_map(|arc| {
            let c = arc.lock().ok()?;
            (c.goal_id == *gid).then(|| c.clock.elapsed_ms())
        })
        .fold(0u64, u64::saturating_add);
    inner
        .budgets
        .retired_ms(gid)
        .saturating_add(root_ms)
        .saturating_add(child_ms)
}

/// 计入内存待结算 token 判断预算是否耗尽（已结算耗尽或 settled + pending 达到上限）。
pub(super) fn usage_exhausted_with_pending(usage: &Usage, pending: i64) -> bool {
    if usage.exhausted() {
        return true;
    }
    let pending = pending.max(0);
    pending > 0
        && usage.limits.tokens.is_some_and(|limit| {
            usage
                .tokens
                .unwrap_or(0)
                .saturating_add(i128::from(pending))
                >= i128::from(limit)
        })
}

pub(super) fn goal_exhausted_with_pending(
    db: &Path,
    goal_id: &GoalId,
    proc_id: &ProcessId,
) -> bool {
    let Ok(board) = Blackboard::new(db) else {
        return false;
    };
    let Ok(usage) = board.goal_usage(goal_id) else {
        return false;
    };
    usage_exhausted_with_pending(&usage, pending_tokens(db, proc_id))
}

pub(super) fn goal_pending_tokens(inner: &KernelInner, db: &Path, goal_id: &GoalId) -> i64 {
    let root_arc = inner
        .roots
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(goal_id)
        .cloned();
    let mut pending = root_arc
        .and_then(|arc| {
            arc.lock()
                .ok()
                .map(|live| pending_tokens(db, &live.process_id))
        })
        .unwrap_or(0);
    for arc in inner.children.all_handles() {
        if let Ok(child) = arc.lock()
            && child.goal_id == *goal_id
            && child.db_path == db
        {
            pending = pending.saturating_add(pending_tokens(db, &child.process_id));
        }
    }
    pending
}

pub(super) fn goal_usage_exhausted(
    inner: &KernelInner,
    db: &Path,
    goal_id: &GoalId,
    usage: &Usage,
) -> bool {
    usage_exhausted_with_pending(usage, goal_pending_tokens(inner, db, goal_id))
}
