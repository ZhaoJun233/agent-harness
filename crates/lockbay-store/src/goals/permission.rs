use super::{now_utc, record, require_goal};
use crate::{Blackboard, BoardError, StoreError};
use lockbay_core::{GoalId, PermissionMode};
use rusqlite::{TransactionBehavior, params};

impl Blackboard {
    /// Atomically update permission mode and optional reasoning_effort in one transaction.
    pub fn update_goal_permission_config(
        &mut self,
        goal_id: &GoalId,
        mode: PermissionMode,
        effort: Option<&str>,
    ) -> Result<record::GoalRecord, BoardError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let existing = require_goal(&tx, goal_id)?;
        if existing.state.is_terminal() {
            return Err(BoardError::Conflict(format!(
                "Cannot change permission mode on terminal goal {goal_id}"
            )));
        }
        if !mode.allows_isolation(existing.isolation_mode) {
            return Err(BoardError::Validation(
                "full_access permission mode requires isolated worktree".into(),
            ));
        }
        let now = now_utc(&tx)?;
        match effort {
            Some(value) => tx
                .execute(
                    "UPDATE goals SET permission_mode = ?1, reasoning_effort = ?2, updated_at = ?3 WHERE goal_id = ?4;",
                    params![mode.as_str(), value, now, goal_id.as_str()],
                )
                .map_err(StoreError::from)?,
            None => tx
                .execute(
                    "UPDATE goals SET permission_mode = ?1, updated_at = ?2 WHERE goal_id = ?3;",
                    params![mode.as_str(), now, goal_id.as_str()],
                )
                .map_err(StoreError::from)?,
        };
        let updated = require_goal(&tx, goal_id)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(updated)
    }
}
