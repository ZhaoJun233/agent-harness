use super::{
    budget_tracker::{clear_process_usage_state, flush_pending_usage, total_goal_exec_ms},
    gc_worktree::cleanup_goal_worktrees,
    handoff::{reap_in_db, record_status_event},
    review_bundle::remove_review_bundle,
    rpc_wire::{KernelNotice, ProcessUsageView},
    service::{AgentOsKernel, KernelInner},
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    tasks::{logs::db_path, map_board_err},
};
use lockbay_core::{GoalId, GoalState, ProcessId, ProcessState};
use lockbay_store::{Blackboard, usage::Charge};
use serde_json::json;
use std::{collections::HashSet, path::Path, sync::Arc};

/// 原子级联终止整个 Goal 进程树（Root + 全量活跃子进程），吊销令牌、落盘审计并清理 Worktree。
pub(super) fn cascade_kill_goal(
    inner: &Arc<KernelInner>,
    repo_root: &Path,
    goal_id: &GoalId,
    reason: &str,
) {
    let summary = format!("Cascade killed: {reason}");
    let victims: Vec<_> = inner
        .children
        .all_handles()
        .into_iter()
        .filter(|arc| arc.lock().is_ok_and(|c| c.goal_id == *goal_id))
        .filter_map(|arc| {
            let pid = arc.lock().ok()?.process_id.clone();
            inner.children.remove(&pid)
        })
        .collect();
    let root_opt = inner
        .roots
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(goal_id);
    inner.tokens.revoke_goal(goal_id);
    let Ok(db) = db_path(repo_root) else {
        return;
    };
    let mut ws_id = String::new();
    for arc in victims {
        let pid = {
            let mut c = arc.lock().unwrap_or_else(|e| e.into_inner());
            ws_id = c.workspace_id.clone();
            c.kill_tree();
            c.process_id.clone()
        };
        let _ = flush_pending_usage(&db, goal_id, &pid);
        clear_process_usage_state(&db, &pid);
        if let Ok(mut board) = Blackboard::new(&db) {
            let _ = board.cancel_open_asks(&pid);
            let _ = reap_in_db(
                inner,
                &mut board,
                &ws_id,
                &pid,
                (ProcessState::Failed, summary.clone()),
            );
        }
    }
    if let Some(arc) = root_opt {
        let (pid, terminals) = {
            let mut r = arc.lock().unwrap_or_else(|e| e.into_inner());
            ws_id = r.config.workspace_id.clone();
            r.kill_tree();
            (r.process_id.clone(), r.config.terminals.clone())
        };
        terminals.mark_process_channel_ended(pid.as_safe_id());
        let _ = flush_pending_usage(&db, goal_id, &pid);
        clear_process_usage_state(&db, &pid);
        if let Ok(mut board) = Blackboard::new(&db) {
            let _ = board.cancel_open_asks(&pid);
            let _ = reap_in_db(
                inner,
                &mut board,
                &ws_id,
                &pid,
                (ProcessState::Failed, summary.clone()),
            );
        }
        record_status_event(
            inner,
            &db,
            goal_id,
            &pid,
            json!({ "event": "budget_exhausted", "goal_id": goal_id.as_str(), "reason": reason }),
        );
    }
    let _ = cleanup_goal_worktrees(repo_root, goal_id);
    if let Ok(mut board) = Blackboard::new(&db)
        && let Ok(Some(goal)) = board.get_goal(goal_id)
        && !goal.state.is_terminal()
    {
        super::session_meta::mark_failure(&db, goal_id, "budget_exhausted", false);
        if let Ok(failed) = board.update_goal_state(goal_id, GoalState::Failed) {
            let ws = if ws_id.is_empty() {
                failed.workspace_id.clone()
            } else {
                ws_id
            };
            let view = super::session_meta::goal_view_with_meta_db(&db, failed, None);
            inner.emit(KernelNotice::GoalUpdated {
                workspace_id: ws,
                payload: view,
            });
        }
    }
    inner.budgets.clear_goal(goal_id);
    inner.prune_transcript_if_idle(goal_id);
    inner.children.notify_changed();
}
fn kill_over_budget_children(
    inner: &Arc<KernelInner>,
    repo_root: &Path,
    db: &Path,
) -> (HashSet<GoalId>, usize) {
    let mut kills = 0usize;
    let mut active_goals = HashSet::new();
    for arc in inner.children.all_handles() {
        let expired = {
            let c = arc.lock().unwrap_or_else(|e| e.into_inner());
            if c.db_path != db {
                continue;
            }
            active_goals.insert(c.goal_id.clone());
            c.max_exec_ms
                .filter(|&limit| c.clock.elapsed_ms() >= limit)
                .map(|_| {
                    (
                        c.process_id.clone(),
                        c.goal_id.clone(),
                        c.workspace_id.clone(),
                    )
                })
        };
        if let Some((pid, gid, ws)) = expired
            && let Some(removed) = inner.children.remove(&pid)
        {
            let elapsed = {
                let mut c = removed.lock().unwrap_or_else(|e| e.into_inner());
                let ms = c.clock.elapsed_ms();
                c.kill_tree();
                ms
            };
            inner.budgets.add_retired_ms(&gid, elapsed);
            inner.tokens.revoke_process(&pid);
            let _ = flush_pending_usage(db, &gid, &pid);
            clear_process_usage_state(db, &pid);
            if let Ok(mut board) = Blackboard::new(db) {
                let _ = board.cancel_open_asks(&pid);
                let _ = reap_in_db(
                    inner,
                    &mut board,
                    &ws,
                    &pid,
                    (
                        ProcessState::Failed,
                        "Child execution time budget exceeded".into(),
                    ),
                );
            }
            remove_review_bundle(repo_root, &gid, &pid);
            record_status_event(
                inner,
                db,
                &gid,
                &pid,
                json!({ "event": "child_budget_exceeded", "process_id": pid.as_str() }),
            );
            inner.children.notify_changed();
            kills += 1;
        }
    }
    (active_goals, kills)
}
impl AgentOsKernel {
    pub fn record_process_usage(
        &self,
        repo_root: &Path,
        process_id: &ProcessId,
        request_id: &str,
        usage: (Option<i64>, Option<Charge>),
    ) -> Result<ProcessUsageView> {
        let db = db_path(repo_root)?;
        let mut board = Blackboard::new(&db).map_err(map_board_err)?;
        let proc = board
            .get_process(process_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Process not found: {process_id}")))?;
        board
            .admit_process_usage(&proc.goal_id, process_id, request_id)
            .map_err(map_board_err)?;
        board
            .settle_process_usage(process_id, request_id, usage.0, usage.1)
            .map_err(map_board_err)?;
        let proc_usage = board.process_usage(process_id).map_err(map_board_err)?;
        drop(board);
        let _ = self.enforce_budgets(repo_root);
        Ok(ProcessUsageView::from_usage(
            process_id.to_string(),
            proc.goal_id.to_string(),
            proc_usage,
        ))
    }

    /// 检查单子进程执行时长配额与 Goal 级总预算（Token / 费用 / 累计运行时间），超限即时强杀回收。
    pub fn enforce_budgets(&self, repo_root: &Path) -> Result<usize> {
        let db = db_path(repo_root)?;
        if !db.exists() {
            return Ok(0);
        }
        let (mut active_goals, mut kills) = kill_over_budget_children(&self.inner, repo_root, &db);
        let guard = self.inner.roots.lock().unwrap_or_else(|e| e.into_inner());
        let handles: Vec<_> = guard.values().cloned().collect();
        drop(guard);
        for arc in handles {
            if let Ok(live) = arc.lock()
                && live.config.db_path == db
            {
                active_goals.insert(live.config.goal_id.clone());
            }
        }
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let mut to_kill: Vec<(GoalId, &'static str)> = Vec::new();
        for gid in active_goals {
            if board.goal_usage(&gid).is_ok_and(|u| {
                super::budget_tracker::goal_usage_exhausted(&self.inner, &db, &gid, &u)
            }) {
                to_kill.push((gid, "Goal usage budget exhausted"));
                continue;
            }
            if let Some(limit_ms) = self.inner.budgets.goal_exec_limit(&gid)
                && total_goal_exec_ms(&self.inner, &gid) >= limit_ms
            {
                to_kill.push((gid, "Goal execution time budget exhausted"));
            }
        }
        drop(board);
        for (gid, reason) in to_kill {
            cascade_kill_goal(&self.inner, repo_root, &gid, reason);
            kills += 1;
        }
        Ok(kills)
    }
}
