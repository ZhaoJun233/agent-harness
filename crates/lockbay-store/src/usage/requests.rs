use super::{Charge, Usage, charge, read};
use crate::{Attempt, Blackboard, BoardError, StoreError, blackboard::require_task};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

#[derive(serde::Serialize)]
pub struct Receipt {
    pub request_id: String,
    pub attempt: i64,
    pub tokens: Option<i64>,
    pub cost: Option<Charge>,
}

fn conflict() -> BoardError {
    BoardError::Conflict("Usage request or settlement conflict".into())
}

fn merge<T: Eq>(old: Option<T>, new: Option<T>) -> Result<Option<T>, BoardError> {
    if old.is_some() && new.is_some() && old != new {
        return Err(conflict());
    }
    Ok(old.or(new))
}

impl Blackboard {
    pub fn receipts(&self, task: &str, offset: u32) -> Result<Vec<Receipt>, BoardError> {
        require_task(&self.conn, task)?;
        let mut statement = self
            .conn
            .prepare(
                "SELECT tokens,currency,minor,request_id,attempt FROM meter_requests
            WHERE task=?1 ORDER BY rowid LIMIT 50 OFFSET ?2",
            )
            .map_err(StoreError::from)?;
        let rows = statement
            .query_map(params![task, offset], |row| {
                Ok(Receipt {
                    request_id: row.get(3)?,
                    attempt: row.get(4)?,
                    tokens: row.get(0)?,
                    cost: charge(row)?,
                })
            })
            .map_err(StoreError::from)?;
        Ok(rows.collect::<Result<_, _>>().map_err(StoreError::from)?)
    }

    pub fn admit(&mut self, owner: &Attempt, request: &str) -> Result<Usage, BoardError> {
        let transaction = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let task = require_task(&transaction, &owner.task)?;
        let usage = read(&transaction, &owner.task)?;
        if task.attempt_count != owner.number
            || task.assigned_agent_id.as_ref() != Some(&owner.agent)
            || !matches!(
                task.status,
                crate::TaskStatus::Running | crate::TaskStatus::Verifying
            )
            || usage.pending()
            || usage.exhausted()
            || request.is_empty()
            || request.len() > 128
            || !request.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err(conflict());
        }
        let inserted = transaction
            .execute(
                "INSERT INTO meter_requests(request_id,task,attempt)
            VALUES(?1,?2,?3) ON CONFLICT(request_id) DO NOTHING",
                params![request, owner.task, owner.number],
            )
            .map_err(StoreError::from)?;
        if inserted != 1 {
            return Err(conflict());
        }
        let usage = read(&transaction, &owner.task)?;
        transaction.commit().map_err(StoreError::from)?;
        Ok(usage)
    }

    pub fn settle(
        &mut self,
        task: &str,
        request: &str,
        tokens: Option<i64>,
        cost: Option<Charge>,
    ) -> Result<Usage, BoardError> {
        if tokens.is_none() && cost.is_none()
            || tokens.is_some_and(|amount| amount < 0)
            || cost.as_ref().is_some_and(|charge| !charge.valid(0))
        {
            return Err(BoardError::Validation("Invalid actual usage".into()));
        }
        let transaction = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let (previous, billed) = transaction
            .query_row(
                "SELECT tokens,currency,minor FROM meter_requests WHERE task=?1 AND request_id=?2",
                [task, request],
                |row| Ok((row.get::<_, Option<i64>>(0)?, charge(row)?)),
            )
            .optional()
            .map_err(StoreError::from)?
            .ok_or_else(conflict)?;
        let changed =
            (previous.is_none() && tokens.is_some()) || (billed.is_none() && cost.is_some());
        let tokens = merge(previous, tokens)?;
        let cost = merge(billed, cost)?;
        let before = read(&transaction, task)?;
        if !changed {
            return Ok(before);
        }
        if let (Some(limit), Some(actual)) = (&before.limits.cost, &cost)
            && limit.currency != actual.currency
        {
            return Err(conflict());
        }
        let cost = cost.as_ref();
        transaction.execute("UPDATE meter_requests SET tokens=?3,currency=?4,minor=?5 WHERE task=?1 AND request_id=?2",
            params![task, request, tokens, cost.map(|value| &value.currency),cost.map(|value| value.minor)]).map_err(StoreError::from)?;
        let usage = read(&transaction, task)?;
        if !before.exhausted() && usage.exhausted() {
            transaction.execute("UPDATE tasks SET status='FAILED',summary_result='Task budget exhausted',
               updated_at=strftime('%Y-%m-%dT%H:%M:%f+00:00','now') WHERE task_id=?1 AND status IN ('PENDING','FAILED')
               AND (summary_result IS NULL OR summary_result!='Task budget exhausted')",[task]).map_err(StoreError::from)?;
        }
        transaction.commit().map_err(StoreError::from)?;
        Ok(usage)
    }
}
