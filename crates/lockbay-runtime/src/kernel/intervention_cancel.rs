use super::{
    gc_worktree::cleanup_process_worktree, handoff::reap_in_db,
    review_bundle::remove_review_bundle, service::AgentOsKernel, wire::ProcessView,
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    tasks::{logs::db_path, map_board_err},
};
use lockbay_core::{ProcessId, ProcessKind, ProcessState};
use lockbay_store::Blackboard;
use std::path::Path;

impl AgentOsKernel {
    pub fn cancel_process(&self, repo_root: &Path, proc_id: &ProcessId) -> Result<ProcessView> {
        let db = db_path(repo_root)?;
        let mut board = Blackboard::new(&db).map_err(map_board_err)?;
        let existing = board
            .get_process(proc_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Process not found: {proc_id}")))?;
        let ws = board
            .get_goal(&existing.goal_id)
            .map_err(map_board_err)?
            .map(|g| g.workspace_id)
            .unwrap_or_default();

        if let Some(child_arc) = self.inner.children.remove(proc_id) {
            let mut c = child_arc.lock().unwrap_or_else(|e| e.into_inner());
            self.inner
                .budgets
                .add_retired_ms(&existing.goal_id, c.clock.elapsed_ms());
            c.kill_tree();
        } else {
            let root_arc = {
                let mut roots = self.inner.roots.lock().unwrap_or_else(|e| e.into_inner());
                let matches = roots
                    .get(&existing.goal_id)
                    .is_some_and(|arc| arc.lock().is_ok_and(|r| r.process_id == *proc_id));
                if matches {
                    roots.remove(&existing.goal_id)
                } else {
                    None
                }
            };
            if let Some(arc) = root_arc {
                arc.lock().unwrap_or_else(|e| e.into_inner()).kill_tree();
            }
        }
        self.inner.tokens.revoke_process(proc_id);
        self.inner.coord.forget_process(proc_id);
        let _ = board.cancel_open_asks(proc_id);
        reap_in_db(
            &self.inner,
            &mut board,
            &ws,
            proc_id,
            (
                ProcessState::Cancelled,
                "Cancelled via single-process intervention".into(),
            ),
        )?;
        if existing.kind == ProcessKind::Reviewer {
            remove_review_bundle(repo_root, &existing.goal_id, proc_id);
            let _ = cleanup_process_worktree(repo_root, proc_id);
        }
        self.inner.children.notify_changed();
        let updated = board
            .get_process(proc_id)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Process not found: {proc_id}")))?;
        Ok(ProcessView::from(updated))
    }
}
