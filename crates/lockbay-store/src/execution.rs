use crate::{Blackboard, BoardError, StoreError, TaskRecord, TaskStatus, blackboard::require_task};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use std::time::Duration;

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct ExecutionTime {
    pub total: Duration,
    pub verification: Duration,
}

const OWNED: &str = "task_id=?1 AND assigned_agent_id=?2 AND attempt_count=?3
 AND status IN ('RUNNING','WAITING_APPROVAL','VERIFYING')";

const NEXT: &str = "SELECT task_id FROM tasks t WHERE status='PENDING'
 AND NOT EXISTS(SELECT 1 FROM tasks a WHERE a.assigned_agent_id=?1 AND a.status IN ('RUNNING','WAITING_APPROVAL','VERIFYING'))
 AND NOT EXISTS(SELECT 1 FROM json_each(?2) s WHERE s.value=t.task_id)
 AND NOT EXISTS(SELECT 1 FROM json_each(t.depends_on) d LEFT JOIN tasks p ON p.task_id=d.value WHERE p.task_id IS NULL OR p.status!='COMPLETED')
 ORDER BY t.created_at,t.rowid LIMIT 1";

#[derive(Clone)]
pub struct Attempt {
    pub task: String,
    pub agent: String,
    pub number: i64,
}
pub enum Step<'a> {
    Bind {
        path: &'a str,
        base: &'a str,
    },
    Wait,
    Resume,
    Verify,
    NextRound,
    Defer,
    Finish {
        summary: &'a str,
        snapshot: Option<&'a str>,
    },
}

impl Blackboard {
    pub fn execution_time(&self, owner: &Attempt) -> Result<ExecutionTime, BoardError> {
        let sql = format!(
            "SELECT execution_ns,verification_ns FROM tasks WHERE {OWNED}
            AND verification_ns BETWEEN 0 AND execution_ns"
        );
        self.conn
            .query_row(
                &sql,
                params![owner.task, owner.agent, owner.number],
                |row| {
                    Ok(ExecutionTime {
                        total: Duration::from_nanos(row.get::<_, i64>(0)? as u64),
                        verification: Duration::from_nanos(row.get::<_, i64>(1)? as u64),
                    })
                },
            )
            .optional()
            .map_err(StoreError::from)?
            .ok_or_else(|| BoardError::Conflict("Task attempt no longer active".into()))
    }

    pub fn save_execution_time(
        &self,
        owner: &Attempt,
        used: ExecutionTime,
    ) -> Result<(), BoardError> {
        let sql = format!(
            "UPDATE tasks SET execution_ns=?4,verification_ns=?5 WHERE {OWNED}
            AND execution_ns <= ?4 AND verification_ns <= ?5 AND ?5 <= ?4"
        );
        let nanos = |value: Duration| i64::try_from(value.as_nanos()).unwrap_or(i64::MAX);
        let count = self
            .conn
            .execute(
                &sql,
                params![
                    owner.task,
                    owner.agent,
                    owner.number,
                    nanos(used.total),
                    nanos(used.verification)
                ],
            )
            .map_err(StoreError::from)?;
        if count != 1 {
            return Err(BoardError::Conflict("Stale task accounting".into()));
        }
        Ok(())
    }

    pub fn claim(
        &mut self,
        agent: &str,
        skip: &[String],
    ) -> Result<Option<TaskRecord>, BoardError> {
        let skip = serde_json::to_string(skip).map_err(StoreError::from)?;
        let next = |db: &rusqlite::Connection| {
            db.query_row(NEXT, params![agent, skip], |r| r.get::<_, String>(0))
                .optional()
                .map_err(StoreError::from)
        };
        if next(&self.conn)?.is_none() {
            return Ok(None);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let Some(id) = next(&tx)? else {
            return Ok(None);
        };
        let n = tx.execute("UPDATE tasks SET status='RUNNING',assigned_agent_id=?2,attempt_count=attempt_count+1,updated_at=strftime('%Y-%m-%dT%H:%M:%f+00:00','now') WHERE task_id=?1 AND status='PENDING'",params![id,agent]).map_err(StoreError::from)?;
        if n != 1 {
            return Err(BoardError::Conflict("Task was already claimed".into()));
        }
        let row = require_task(&tx, &id)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(Some(row))
    }

    pub fn advance(&mut self, owner: &Attempt, step: Step<'_>) -> Result<TaskRecord, BoardError> {
        use TaskStatus::{Running, Verifying, WaitingApproval};
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let t = require_task(&tx, &owner.task)?;
        if t.assigned_agent_id.as_deref() != Some(&owner.agent)
            || t.attempt_count != owner.number
            || !t.status.is_active()
        {
            return Err(BoardError::Conflict(
                "Task attempt no longer owns this slot".into(),
            ));
        }
        let (set, a, b) = match step {
            Step::Bind { path, base } if t.status == Running && t.worktree_id.is_none() => (
                "worktree_id=task_id,worktree_path=?2,base_commit=?3",
                Some(path),
                Some(base),
            ),
            Step::Wait if t.status == Running => ("status='WAITING_APPROVAL'", None, None),
            Step::Resume if t.status == WaitingApproval => ("status='RUNNING'", None, None),
            Step::Verify if t.status == Running => ("status='VERIFYING'", None, None),
            Step::NextRound if t.status == Verifying => ("status='RUNNING'", None, None),
            Step::Defer if t.status == Running && t.worktree_id.is_none() => (
                "status='PENDING',assigned_agent_id=NULL,attempt_count=attempt_count-1",
                None,
                None,
            ),
            Step::Finish {
                summary,
                snapshot: Some(sha),
            } if t.status != WaitingApproval && t.worktree_id.is_some() => (
                "status='COMPLETED',summary_result=?2,snapshot_commit=?3",
                Some(summary),
                Some(sha),
            ),
            Step::Finish {
                summary,
                snapshot: None,
            } => (
                "status='FAILED',summary_result=?2,snapshot_commit=NULL",
                Some(summary),
                None,
            ),
            _ => {
                return Err(BoardError::Conflict(format!(
                    "Invalid transition from {}",
                    t.status.as_str()
                )));
            }
        };
        let sql = format!(
            "UPDATE tasks SET {set},updated_at=strftime('%Y-%m-%dT%H:%M:%f+00:00','now') WHERE task_id=?1"
        );
        let mut q = tx.prepare(&sql).map_err(StoreError::from)?;
        let args: [&dyn rusqlite::ToSql; 3] = [&owner.task, &a, &b];
        q.execute(&args[..q.parameter_count()])
            .map_err(StoreError::from)?;
        drop(q);
        let updated = require_task(&tx, &owner.task)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(updated)
    }
}
