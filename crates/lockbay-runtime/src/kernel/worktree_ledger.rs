use super::{AgentOsKernel, DEFAULT_WORKTREE_TTL_SECS};
use crate::{
    artifacts::{ArtifactError, Result},
    tasks::logs::db_path,
    worktrees::inventory,
};
use chrono::{DateTime, Utc};
use lockbay_core::{ProcessId, ProcessKind};
use lockbay_store::{Blackboard, ProcessRecord};
use schemars::JsonSchema;
use serde::Serialize;
use std::{collections::HashSet, path::Path, time::Duration};

#[derive(Serialize, JsonSchema)]
pub struct WorktreeLedger {
    as_of: String,
    effective_ttl_ms: u64,
    startup_ttl_ms: u64,
    items: Vec<Item>,
}
#[derive(Serialize, JsonSchema)]
struct Item {
    worktree_id: String,
    branch: String,
    ownership: &'static str,
    goal_id: Option<String>,
    process_id: Option<String>,
    status: &'static str,
    expires_at: Option<String>,
    retention_reason: &'static str,
    can_merge: bool,
    can_teardown: bool,
    disabled_reason: &'static str,
}
impl Item {
    fn new(worktree_id: String, branch: String) -> Self {
        Self {
            worktree_id,
            branch,
            ownership: "unknown",
            goal_id: None,
            process_id: None,
            status: "unknown",
            expires_at: None,
            retention_reason: "unknown",
            can_merge: false,
            can_teardown: false,
            disabled_reason: "首版仅开放只读台账与可用的 Diff，合并与拆解由内核仲裁负责。",
        }
    }
    fn classify(&mut self, board: &Blackboard, proc: ProcessRecord, live: bool, ttl: Duration) {
        self.ownership = "process";
        self.goal_id = Some(proc.goal_id.to_string());
        self.process_id = Some(proc.process_id.to_string());
        if live || proc.state.is_live() {
            self.status = "live";
            self.retention_reason = "live";
            return;
        }
        let Ok(Some(goal)) = board.get_goal(&proc.goal_id) else {
            return;
        };
        self.status = proc.state.as_str();
        if goal.state.is_terminal() {
            self.retention_reason = "terminal_goal";
        } else if proc.kind != ProcessKind::Worker {
            self.retention_reason = "non_worker";
        } else if let Ok(updated) = DateTime::parse_from_rfc3339(&proc.updated_at)
            && let Ok(delta) = chrono::Duration::from_std(ttl)
            && let Some(expiry) = updated.with_timezone(&Utc).checked_add_signed(delta)
        {
            self.expires_at = Some(expiry.to_rfc3339());
            self.retention_reason = "worker_ttl";
        }
    }
}
impl AgentOsKernel {
    pub fn worktree_ledger(&self, root: &Path, ttl: Duration) -> Result<WorktreeLedger> {
        let ids = inventory(root)?;
        let live = self.live_process_ids();
        let path = db_path(root)?;
        let board = if path.try_exists()? {
            Some(
                Blackboard::read_snapshot(&path)
                    .map_err(|_| ArtifactError::Conflict("Worktree snapshot unavailable".into()))?,
            )
        } else {
            None
        };
        let tasks = board
            .as_ref()
            .and_then(|b| b.task_worktree_ids().ok())
            .unwrap_or_default();
        let mut items = Vec::with_capacity(ids.len());
        for (id, branch) in ids {
            let mut item = Item::new(id, branch);
            identify(&mut item, board.as_ref(), &tasks, &live, ttl);
            items.push(item);
        }
        Ok(WorktreeLedger {
            as_of: Utc::now().to_rfc3339(),
            effective_ttl_ms: u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX),
            startup_ttl_ms: DEFAULT_WORKTREE_TTL_SECS * 1000,
            items,
        })
    }
}
fn identify(
    item: &mut Item,
    board: Option<&Blackboard>,
    tasks: &HashSet<String>,
    live: &HashSet<ProcessId>,
    ttl: Duration,
) {
    let id = &item.worktree_id;
    if !id.starts_with("proc-") {
        if tasks.contains(id) {
            item.ownership = "task";
            item.retention_reason = "task";
            item.disabled_reason = "只读台账，请在任务工作区管理任务工作树。";
        }
        return;
    }
    let Ok(pid) = id.parse::<ProcessId>() else {
        return;
    };
    let active = live.contains(&pid);
    if let Some(b) = board
        && let Ok(Some(proc)) = b.get_process(&pid)
    {
        item.classify(b, proc, active, ttl);
    } else if active {
        item.ownership = "process";
        item.process_id = Some(pid.to_string());
        item.status = "live";
        item.retention_reason = "live";
    }
}
