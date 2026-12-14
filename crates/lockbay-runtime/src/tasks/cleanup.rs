use super::*;
use lockbay_store::RetryPatch;

impl TaskBoard<'_> {
    pub fn retry(&self, task_id: &SafeId, input: RetryTask) -> Result<TaskSpec> {
        self.prepare_retry(task_id, input)?()
    }

    pub fn prepare_retry(
        &self,
        task_id: &SafeId,
        input: RetryTask,
    ) -> Result<impl FnOnce() -> Result<TaskSpec> + use<>> {
        if let VerifyCmdPatch::Set(ref cmd) = input.verify_cmd {
            validate_verify_cmd(cmd.as_deref())?;
        }
        let path = logs::db_path(self.repo)?;
        let mut board = Blackboard::new(&path).map_err(map_board_err)?;
        let id_str = task_id.to_string();
        let existing = board
            .get(&id_str)
            .map_err(map_board_err)?
            .ok_or_else(|| E::Missing(format!("Task not found: {id_str}")))?;
        if existing.status != TaskStatus::Failed {
            return Err(E::Conflict(format!(
                "Only FAILED tasks can be retried (current: {})",
                existing.status.as_str()
            )));
        }
        let cleanup_wt = self.resolve_cleanup_worktree(&existing.worktree_id, task_id)?;
        if let Some(ref wt_id) = cleanup_wt {
            if self
                .active_worktrees
                .contains(&normalize_id_key(&wt_id.to_string()))
            {
                return Err(E::Conflict(format!("Worktree {wt_id} is still busy")));
            }
            Worktree::locate(self.repo, wt_id)?.remove_for_retry()?;
        }
        let next_verify = match input.verify_cmd {
            VerifyCmdPatch::Keep => existing.verify_cmd,
            VerifyCmdPatch::Set(opt) => opt.and_then(|s| {
                let trimmed = s.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            }),
        };
        let next_prompt = input.prompt.unwrap_or(existing.prompt);
        Ok(move || {
            let updated = board
                .retry(
                    &id_str,
                    &RetryPatch {
                        prompt: next_prompt,
                        verify_cmd: next_verify,
                    },
                )
                .map_err(map_board_err)?;
            Ok(updated.into())
        })
    }

    pub fn delete(&self, task_id: &SafeId) -> Result<(DeletedTask, Vec<serde_json::Value>)> {
        self.prepare_delete(task_id)?()
    }

    pub fn prepare_delete(
        &self,
        task_id: &SafeId,
    ) -> Result<impl FnOnce() -> Result<(DeletedTask, Vec<serde_json::Value>)> + use<>> {
        let path = logs::db_path(self.repo)?;
        let mut board = Blackboard::new(&path).map_err(map_board_err)?;
        let id_str = task_id.to_string();
        let all_tasks = board.list().map_err(map_board_err)?;
        let existing = all_tasks
            .iter()
            .find(|t| t.task_id == id_str)
            .ok_or_else(|| E::Missing(format!("Task not found: {id_str}")))?;
        if existing.status.is_active() {
            return Err(E::Conflict(format!("Cannot delete active task {id_str}")));
        }
        if let Some(child) = all_tasks.iter().find(|t| {
            t.status != TaskStatus::Completed && t.depends_on.iter().any(|d| d == &id_str)
        }) {
            return Err(E::Conflict(format!(
                "Task {id_str} is required by unfinished task {}",
                child.task_id
            )));
        }
        usage::check_delete(&board, &id_str)?;
        let cleanup_wt = self.resolve_cleanup_worktree(&existing.worktree_id, task_id)?;
        let cleanup = if let Some(ref wt_id) = cleanup_wt {
            if self
                .active_worktrees
                .contains(&normalize_id_key(&wt_id.to_string()))
            {
                return Err(E::Conflict(format!(
                    "Task {id_str} worktree is currently active"
                )));
            }
            Some(Worktree::locate(self.repo, wt_id)?.prepare_remove()?)
        } else {
            None
        };
        let task_id = task_id.clone();
        Ok(move || {
            let updates = match cleanup {
                Some(removal) => removal.publish()?.1,
                None => Vec::new(),
            };
            logs::delete_artifacts(&path, &task_id)?;
            board.delete(&id_str).map_err(map_board_err)?;
            Ok((
                DeletedTask {
                    task_id: id_str,
                    deleted: true,
                },
                updates,
            ))
        })
    }
}
