use super::{
    gc_worktree::cleanup_goal_worktrees,
    handoff::perform_handoff,
    model::resolve_reasoning_effort,
    rpc_wire::KernelNotice,
    service::AgentOsKernel,
    wire::{GoalMessageRequest, GoalView, ProcessView, UpdatePermissionRequest},
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    tasks::{logs::db_path, map_board_err},
};
use lockbay_core::{
    GoalId, GoalState, IsolationMode, PermissionMode, ProcessState, TranscriptKind,
};
use lockbay_store::{Blackboard, NewTranscriptEvent, ProcessStatePatch};
use serde_json::json;
use std::path::Path;

impl AgentOsKernel {
    pub fn send_goal_message(
        &self,
        repo_root: &Path,
        goal_id: &GoalId,
        req: GoalMessageRequest,
    ) -> Result<GoalView> {
        let content = req.content.trim();
        if content.is_empty() {
            return Err(E::Invalid("message content must be non-empty".into()));
        }
        let db = db_path(repo_root)?;
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let goal = board
            .get_goal(goal_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Goal not found: {goal_id}")))?;
        if goal.state.is_terminal() {
            return Err(E::Conflict(format!("Goal {goal_id} is terminal")));
        }
        drop(board);

        let needs_handoff = {
            let roots = self.inner.roots.lock().unwrap_or_else(|e| e.into_inner());
            roots.get(goal_id).and_then(|r| {
                r.lock()
                    .ok()
                    .filter(|l| l.turns >= l.config.max_turns)
                    .map(|l| l.process_id.clone())
            })
        };
        if let Some(old_pid) = needs_handoff {
            perform_handoff(&self.inner, goal_id, &old_pid, "turn_limit")?;
        }
        let live_arc = {
            let roots = self.inner.roots.lock().unwrap_or_else(|e| e.into_inner());
            roots
                .get(goal_id)
                .cloned()
                .ok_or_else(|| E::Conflict(format!("No active Root process for goal {goal_id}")))?
        };
        let (proc_id, stdin_open) = {
            let live = live_arc.lock().unwrap_or_else(|e| e.into_inner());
            (live.process_id.clone(), live.stdin.is_some())
        };
        if !stdin_open {
            return Err(E::Conflict("Root process stdin closed".into()));
        }
        // 先串行落盘并广播 user_message，再投递 stdin，确保用户消息严格先于子进程响应。
        let _ = self.inner.append_and_publish_transcript(
            &db,
            &NewTranscriptEvent {
                goal_id: goal_id.clone(),
                process_id: proc_id.clone(),
                kind: TranscriptKind::Status,
                payload_json: json!({ "event": "user_message", "content": content }).to_string(),
            },
        );
        {
            let mut live = live_arc.lock().unwrap_or_else(|e| e.into_inner());
            live.send_line(content)?;
            live.turns = live.turns.saturating_add(1);
        }
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let updated = board
            .get_goal(goal_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Goal not found: {goal_id}")))?;
        Ok(GoalView::from_record(updated, Some(proc_id.to_string())))
    }

    pub fn update_goal_permission(
        &self,
        repo_root: &Path,
        goal_id: &GoalId,
        req: UpdatePermissionRequest,
    ) -> Result<GoalView> {
        let mode: PermissionMode = req
            .permission_mode
            .parse()
            .map_err(|err: lockbay_core::InvalidAgentOsValue| E::Invalid(err.to_string()))?;
        let effort = match req.reasoning_effort.as_deref() {
            Some(raw) => resolve_reasoning_effort("custom", Some(raw))?,
            None => None,
        };
        let db = db_path(repo_root)?;
        let mut board = Blackboard::new(&db).map_err(map_board_err)?;
        let existing = board
            .get_goal(goal_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Goal not found: {goal_id}")))?;
        if mode == PermissionMode::FullAccess && existing.isolation_mode != IsolationMode::Worktree
        {
            return Err(E::Invalid("full_access requires worktree isolation".into()));
        }
        let mut updated = board
            .update_goal_permission(goal_id, mode)
            .map_err(map_board_err)?;
        if let Some(eff) = effort.as_deref() {
            updated = board
                .update_goal_reasoning_effort(goal_id, Some(eff))
                .map_err(map_board_err)?;
        }
        let root_pid = self
            .inner
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(goal_id)
            .and_then(|r| r.lock().ok().map(|l| l.process_id.to_string()));
        let ws = updated.workspace_id.clone();
        let view = GoalView::from_record(updated, root_pid);
        self.inner.emit(KernelNotice::GoalUpdated {
            workspace_id: ws,
            payload: view.clone(),
        });
        Ok(view)
    }

    pub fn cancel_goal(&self, repo_root: &Path, goal_id: &GoalId) -> Result<GoalView> {
        self.inner
            .children
            .cancel_goal_children(&self.inner, goal_id);
        let live_opt = self
            .inner
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(goal_id);
        let killed_pid = live_opt.map(|arc| {
            let mut live = arc.lock().unwrap_or_else(|e| e.into_inner());
            live.kill_tree();
            live.process_id.clone()
        });
        self.inner.tokens.revoke_goal(goal_id);

        let db = db_path(repo_root)?;
        let mut board = Blackboard::new(&db).map_err(map_board_err)?;
        if let Some(proc_id) = killed_pid
            && let Some(rec) = board.get_process(&proc_id).map_err(map_board_err)?
            && rec.state.is_live()
        {
            let _ = board.update_process_state(
                &proc_id,
                &ProcessStatePatch {
                    next_state: ProcessState::Cancelled,
                    worktree_path: None,
                    snapshot_commit: None,
                    exit_summary: Some("Cancelled by user".into()),
                },
            );
            if let Ok(reaped) = board.update_process_state(
                &proc_id,
                &ProcessStatePatch {
                    next_state: ProcessState::Reaped,
                    worktree_path: None,
                    snapshot_commit: None,
                    exit_summary: None,
                },
            ) {
                let ws = board
                    .get_goal(goal_id)
                    .ok()
                    .flatten()
                    .map(|g| g.workspace_id)
                    .unwrap_or_default();
                self.inner.emit(KernelNotice::ProcessReaped {
                    workspace_id: ws,
                    payload: ProcessView::from(reaped),
                });
            }
        }
        let updated = board
            .update_goal_state(goal_id, GoalState::Cancelled)
            .map_err(map_board_err)?;
        let ws = updated.workspace_id.clone();
        let view = GoalView::from_record(updated, None);
        self.inner.emit(KernelNotice::GoalUpdated {
            workspace_id: ws,
            payload: view.clone(),
        });
        let _ = cleanup_goal_worktrees(repo_root, goal_id);
        self.inner.budgets.clear_goal(goal_id);
        self.inner.prune_transcript_if_idle(goal_id);
        Ok(view)
    }

    /// 关闭单个工作区时停止所属活跃 Root 进程树、吊销令牌并回收对应 Transcript 通道。
    pub fn close_workspace(&self, workspace_id: &str) {
        self.inner
            .children
            .kill_workspace_children(&self.inner.tokens, workspace_id);
        let victims: Vec<_> = {
            let mut roots = self.inner.roots.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<_> = roots
                .iter()
                .filter(|(_, arc)| {
                    arc.lock()
                        .is_ok_and(|live| live.config.workspace_id == workspace_id)
                })
                .map(|(gid, _)| gid.clone())
                .collect();
            keys.into_iter()
                .filter_map(|gid| roots.remove(&gid).map(|arc| (gid, arc)))
                .collect()
        };
        let mut tx_guard = self
            .inner
            .transcripts
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (gid, arc) in victims {
            tx_guard.remove(&gid);
            if let Ok(mut live) = arc.lock() {
                self.inner.tokens.revoke_process(&live.process_id);
                live.kill_tree();
            }
        }
    }
}
