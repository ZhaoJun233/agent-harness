use super::{logs, map_board_err};
use crate::{artifacts::Result, worktrees::Worktree};
use lockbay_core::SafeId;
use lockbay_store::{Blackboard, Interrupted, recover_interrupted};
use std::path::Path;

pub(crate) fn recover(repo: &Path) -> Result<()> {
    let db = logs::db_path(repo)?;
    if !db.exists() {
        return Ok(());
    }
    let mut board = Blackboard::new(&db).map_err(map_board_err)?;
    let mut pending = Vec::new();
    for task in board
        .list()
        .map_err(map_board_err)?
        .into_iter()
        .filter(|t| t.status.is_active())
    {
        let mut row = Interrupted {
            id: task.task_id,
            previous: task.status,
            worktree: task.worktree_id,
            path: task.worktree_path,
            detail: "Interrupted by unexpected shutdown".into(),
        };
        if board.usage(&row.id).map_err(map_board_err)?.exhausted() {
            row.detail = "Task budget exhausted".into();
        }
        if row.worktree.is_none() {
            let binding = row
                .id
                .parse::<SafeId>()
                .map_err(|e| e.to_string())
                .and_then(|id| Worktree::recover_binding(repo, &id).map_err(|e| e.to_string()));
            match binding {
                Ok(Some((id, path))) => {
                    row.worktree = Some(id);
                    row.path = path;
                }
                Ok(None) => (),
                Err(reason) => {
                    row.detail.push_str("; cleanup pending: ");
                    row.detail.push_str(&reason);
                }
            }
        }
        pending.push(row);
    }
    recover_interrupted(&mut board, &pending).map_err(map_board_err)
}
