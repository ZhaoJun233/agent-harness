use super::{
    rpc_wire::{
        KernelNotice, ProcessLogView, ProcessReviewView, ProcessUsageView, ReapRequest,
        TranscriptEventView,
    },
    service::AgentOsKernel,
    token::ProcessTokenRegistry,
    wire::ProcessView,
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    manual::Terminals,
    mcp_hub::McpHub,
    skills::{SkillDocument, SkillIndex, SkillRegistry},
    tasks::{logs::db_path, map_board_err},
};
use lockbay_core::{GoalId, ProcessId, ProcessState};
use lockbay_store::{Blackboard, ProcessStatePatch};
use std::{path::Path, sync::Arc};
use tokio::sync::broadcast;

impl AgentOsKernel {
    pub fn tokens(&self) -> Arc<ProcessTokenRegistry> {
        Arc::clone(&self.inner.tokens)
    }

    pub fn mcp_hub(&self) -> Arc<McpHub> {
        Arc::clone(&self.inner.mcp_hub)
    }

    pub fn list_processes(&self, repo_root: &Path, goal_id: &GoalId) -> Result<Vec<ProcessView>> {
        let db = db_path(repo_root)?;
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let rows = board.list_processes(goal_id).map_err(map_board_err)?;
        Ok(rows.into_iter().map(ProcessView::from).collect())
    }

    pub fn list_transcript_after(
        &self,
        repo_root: &Path,
        goal_id: &GoalId,
        after_seq: i64,
        limit: u32,
    ) -> Result<Vec<TranscriptEventView>> {
        let db = db_path(repo_root)?;
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let rows = board
            .list_transcript_after(goal_id, after_seq, limit)
            .map_err(map_board_err)?;
        Ok(rows.into_iter().map(TranscriptEventView::from).collect())
    }

    pub fn subscribe_transcript(
        &self,
        goal_id: &GoalId,
    ) -> broadcast::Receiver<TranscriptEventView> {
        self.inner.transcript_tx(goal_id).subscribe()
    }
}

impl AgentOsKernel {
    pub fn process_log(
        &self,
        repo_root: &Path,
        terminals: &Terminals,
        process_id: &ProcessId,
    ) -> Result<ProcessLogView> {
        let db = db_path(repo_root)?;
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let _ = board
            .get_process(process_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Process not found: {process_id}")))?;
        let (content, truncated) = terminals
            .read_process_log(process_id.as_safe_id())
            .unwrap_or_default();
        Ok(ProcessLogView {
            process_id: process_id.to_string(),
            content: super::redaction::redact_text(&content),
            truncated,
        })
    }

    pub fn process_review(
        &self,
        repo_root: &Path,
        terminals: &Terminals,
        process_id: &ProcessId,
    ) -> Result<ProcessReviewView> {
        let db = db_path(repo_root)?;
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let proc = board
            .get_process(process_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Process not found: {process_id}")))?;
        let (content, truncated) = terminals
            .manual_review(process_id.as_safe_id())
            .unwrap_or_default();
        Ok(ProcessReviewView {
            process_id: process_id.to_string(),
            content: super::redaction::redact_text(&content),
            truncated,
            exit_summary: proc.exit_summary.map(|s| super::redaction::redact_text(&s)),
        })
    }

    pub fn process_usage(
        &self,
        repo_root: &Path,
        process_id: &ProcessId,
    ) -> Result<ProcessUsageView> {
        let db = db_path(repo_root)?;
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let proc = board
            .get_process(process_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Process not found: {process_id}")))?;
        let usage = board.process_usage(process_id).map_err(map_board_err)?;
        Ok(ProcessUsageView::from_usage(
            process_id.to_string(),
            proc.goal_id.to_string(),
            usage,
        ))
    }

    pub fn reap_process(
        &self,
        repo_root: &Path,
        process_id: &ProcessId,
        req: ReapRequest,
    ) -> Result<ProcessView> {
        let db = db_path(repo_root)?;
        let mut board = Blackboard::new(&db).map_err(map_board_err)?;
        let existing = board
            .get_process(process_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Process not found: {process_id}")))?;
        if let Some(child_arc) = self.inner.children.remove(process_id) {
            let mut c = child_arc.lock().unwrap_or_else(|e| e.into_inner());
            self.inner
                .budgets
                .add_retired_ms(&existing.goal_id, c.clock.elapsed_ms());
            c.kill_tree();
        }
        let live_opt = {
            let mut roots = self.inner.roots.lock().unwrap_or_else(|e| e.into_inner());
            let matches = roots
                .get(&existing.goal_id)
                .and_then(|r| r.lock().ok().map(|l| l.process_id == *process_id))
                .unwrap_or(false);
            if matches {
                roots.remove(&existing.goal_id)
            } else {
                None
            }
        };
        if let Some(arc) = live_opt {
            let mut r = arc.lock().unwrap_or_else(|e| e.into_inner());
            self.inner
                .budgets
                .add_retired_ms(&existing.goal_id, r.clock.elapsed_ms());
            r.kill_tree();
        }
        self.inner.tokens.revoke_process(process_id);
        self.inner.coord.forget_process(process_id);
        let _ = board.cancel_open_asks(process_id);
        self.inner.children.notify_changed();

        if existing.state == ProcessState::Reaped {
            return Ok(ProcessView::from(existing));
        }
        if existing.state.is_live() {
            let terminal = if req.failed {
                ProcessState::Failed
            } else {
                ProcessState::Completed
            };
            let _ = board.update_process_state(
                process_id,
                &ProcessStatePatch {
                    next_state: terminal,
                    worktree_path: None,
                    snapshot_commit: None,
                    exit_summary: req
                        .exit_summary
                        .map(|s| super::redaction::redact_text(&s))
                        .or_else(|| Some("Reaped via kernel".into())),
                },
            );
        }
        let reaped = board
            .update_process_state(
                process_id,
                &ProcessStatePatch {
                    next_state: ProcessState::Reaped,
                    worktree_path: None,
                    snapshot_commit: None,
                    exit_summary: None,
                },
            )
            .map_err(map_board_err)?;
        let ws = board
            .get_goal(&existing.goal_id)
            .ok()
            .flatten()
            .map(|g| g.workspace_id)
            .unwrap_or_default();
        let view = ProcessView::from(reaped);
        self.inner.emit(KernelNotice::ProcessReaped {
            workspace_id: ws,
            payload: view.clone(),
        });
        Ok(view)
    }

    pub fn shutdown(&self) {
        self.inner.children.kill_all(&self.inner.tokens);
        let drained: Vec<_> = self
            .inner
            .roots
            .lock()
            .map(|mut guard| guard.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for live in drained {
            if let Ok(mut guard) = live.lock() {
                self.inner.tokens.revoke_process(&guard.process_id);
                guard.kill_tree();
            }
        }
        self.inner.mcp_hub.shutdown();
    }
}

impl AgentOsKernel {
    pub fn skills_index(&self, repo_root: &Path) -> Result<SkillIndex> {
        let reg = SkillRegistry::load(&self.inner.data_dir, Some(repo_root))
            .map_err(|err| E::Invalid(err.to_string()))?;
        Ok(reg.index())
    }

    pub fn read_skill(&self, repo_root: &Path, skill_id: &str) -> Result<SkillDocument> {
        let reg = SkillRegistry::load(&self.inner.data_dir, Some(repo_root))
            .map_err(|err| E::Invalid(err.to_string()))?;
        reg.read_skill(skill_id).cloned().map_err(|err| match err {
            crate::skills::SkillError::NotFound(m) => E::Missing(m),
            other => E::Invalid(other.to_string()),
        })
    }
}
