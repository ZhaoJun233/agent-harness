use super::service::KernelInner;
use lockbay_core::{GoalId, ProcessId};
use lockbay_store::{Blackboard, usage::Charge};
use serde_json::Value;
use std::{collections::HashMap, path::Path, sync::Mutex};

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

fn extract_usage_from_json(val: &Value) -> (Option<i64>, Option<Charge>) {
    let mut tokens: Option<i64> = None;
    let mut cost: Option<Charge> = None;
    if val.get("type").and_then(Value::as_str) == Some("usage") {
        tokens = val.get("tokens").and_then(Value::as_i64);
        if let Some(minor) = val.get("cost_minor").and_then(Value::as_i64) {
            let currency = val
                .get("currency")
                .and_then(Value::as_str)
                .unwrap_or("USD")
                .to_owned();
            cost = Some(Charge { currency, minor });
        }
    }
    if tokens.is_none()
        && let Some(u) = val.get("usage").and_then(Value::as_object)
    {
        tokens = u.get("total_tokens").and_then(Value::as_i64).or_else(|| {
            let input = u.get("input_tokens").and_then(Value::as_i64).unwrap_or(0);
            let output = u.get("output_tokens").and_then(Value::as_i64).unwrap_or(0);
            let sum = input.saturating_add(output);
            (sum > 0).then_some(sum)
        });
    }
    (
        tokens.filter(|&t| t > 0),
        cost.filter(|c| c.minor >= 0 && !c.currency.trim().is_empty()),
    )
}

/// 解析进程 JSON 输出中的用量事件并写入 `lockbay-store` 目标账本。
pub(super) fn ingest_stdout_usage(
    db: &Path,
    goal_id: &GoalId,
    proc_id: &ProcessId,
    line: &str,
) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return false;
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return false;
    };
    let (tokens, cost) = extract_usage_from_json(&val);
    if tokens.is_none() && cost.is_none() {
        return false;
    }
    let req_id = format!("u-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let Ok(mut board) = Blackboard::new(db) else {
        return false;
    };
    if board
        .admit_process_usage(goal_id, proc_id, &req_id)
        .is_err()
    {
        return false;
    }
    board
        .settle_process_usage(proc_id, &req_id, tokens, cost)
        .is_ok()
}

pub(super) fn total_goal_exec_ms(inner: &KernelInner, gid: &GoalId) -> u64 {
    let root_ms = inner
        .roots
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(gid)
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
