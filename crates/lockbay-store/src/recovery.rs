use crate::{Blackboard, BoardError, StoreError, TaskStatus};
use rusqlite::{TransactionBehavior, params};

pub struct Interrupted {
    pub id: String,
    pub previous: TaskStatus,
    pub worktree: Option<String>,
    pub path: Option<String>,
    pub detail: String,
}

pub fn recover_interrupted(board: &mut Blackboard, rows: &[Interrupted]) -> Result<(), BoardError> {
    if rows.is_empty() {
        return Ok(());
    }
    let tx = board
        .conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(StoreError::from)?;
    for r in rows {
        if !r.previous.is_active() {
            return Err(BoardError::Conflict(
                "Only active tasks may be recovered".into(),
            ));
        }
        let n = tx.execute("UPDATE tasks SET status='FAILED',assigned_agent_id=NULL,worktree_id=?1,worktree_path=?2,summary_result=?3,updated_at=strftime('%Y-%m-%dT%H:%M:%f+00:00','now') WHERE task_id=?4 AND status=?5",
            params![r.worktree, r.path, r.detail, r.id, r.previous.as_str()]).map_err(StoreError::from)?;
        if n != 1 {
            return Err(BoardError::Conflict(
                "Task changed during workspace recovery".into(),
            ));
        }
    }
    tx.commit().map_err(StoreError::from)?;
    Ok(())
}
