use super::{record, require_process};
use crate::{
    Blackboard, BoardError, StoreError,
    goals::{now_utc, require_goal},
};
use lockbay_core::{GoalId, ProcessId};
use record::{NewProcessAsk, ProcessAskRecord};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

const ASK_COLS: &str = "ask_id,goal_id,from_process_id,to_process_id,question,answer,\
escalated_to_user,status,created_at,answered_at";

fn fetch_ask(
    conn: &rusqlite::Connection,
    ask_id: &str,
) -> Result<Option<ProcessAskRecord>, BoardError> {
    let sql = format!("SELECT {ASK_COLS} FROM process_asks WHERE ask_id = ?1;");
    match conn
        .query_row(&sql, [ask_id], record::map_ask_row)
        .optional()
        .map_err(StoreError::from)?
    {
        Some(parsed) => Ok(Some(parsed?)),
        None => Ok(None),
    }
}

impl Blackboard {
    pub fn create_ask(&mut self, ask: &NewProcessAsk) -> Result<ProcessAskRecord, BoardError> {
        if ask.ask_id.trim().is_empty() || ask.question.trim().is_empty() {
            return Err(BoardError::Validation(
                "Ask id and question must be non-empty".into(),
            ));
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let from = require_process(&tx, &ask.from_process_id)?;
        if from.goal_id != ask.goal_id {
            return Err(BoardError::Validation(
                "Asking process must belong to the target goal".into(),
            ));
        }
        if let Some(to_id) = &ask.to_process_id {
            let to = require_process(&tx, to_id)?;
            if to.goal_id != ask.goal_id {
                return Err(BoardError::Validation(
                    "Recipient process must belong to the target goal".into(),
                ));
            }
        }
        let now = now_utc(&tx)?;
        tx.execute(
            "INSERT INTO process_asks (ask_id,goal_id,from_process_id,to_process_id,\
             question,escalated_to_user,status,created_at) VALUES (?1,?2,?3,?4,?5,0,'OPEN',?6);",
            params![
                ask.ask_id,
                ask.goal_id.as_str(),
                ask.from_process_id.as_str(),
                ask.to_process_id.as_ref().map(ProcessId::as_str),
                ask.question,
                now,
            ],
        )
        .map_err(StoreError::from)?;
        let created = fetch_ask(&tx, &ask.ask_id)?
            .ok_or_else(|| BoardError::NotFound(format!("Ask not found: {}", ask.ask_id)))?;
        tx.commit().map_err(StoreError::from)?;
        Ok(created)
    }

    pub fn reply_ask(
        &mut self,
        ask_id: &str,
        answer: &str,
    ) -> Result<ProcessAskRecord, BoardError> {
        if answer.trim().is_empty() {
            return Err(BoardError::Validation(
                "Ask answer must be non-empty".into(),
            ));
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let existing = fetch_ask(&tx, ask_id)?
            .ok_or_else(|| BoardError::NotFound(format!("Ask not found: {ask_id}")))?;
        if existing.status != record::AskStatus::Open {
            return Err(BoardError::Conflict(format!(
                "Ask {ask_id} is already {}",
                existing.status.as_str()
            )));
        }
        let now = now_utc(&tx)?;
        tx.execute(
            "UPDATE process_asks SET status = 'ANSWERED', answer = ?1, answered_at = ?2 \
             WHERE ask_id = ?3 AND status = 'OPEN';",
            params![answer, now, ask_id],
        )
        .map_err(StoreError::from)?;
        let updated = fetch_ask(&tx, ask_id)?
            .ok_or_else(|| BoardError::NotFound(format!("Ask not found: {ask_id}")))?;
        tx.commit().map_err(StoreError::from)?;
        Ok(updated)
    }

    pub fn escalate_ask(&mut self, ask_id: &str) -> Result<ProcessAskRecord, BoardError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let existing = fetch_ask(&tx, ask_id)?
            .ok_or_else(|| BoardError::NotFound(format!("Ask not found: {ask_id}")))?;
        if existing.status != record::AskStatus::Open {
            return Err(BoardError::Conflict(format!(
                "Cannot escalate closed ask {ask_id}"
            )));
        }
        tx.execute(
            "UPDATE process_asks SET escalated_to_user = 1 WHERE ask_id = ?1 AND status = 'OPEN';",
            [ask_id],
        )
        .map_err(StoreError::from)?;
        let updated = fetch_ask(&tx, ask_id)?
            .ok_or_else(|| BoardError::NotFound(format!("Ask not found: {ask_id}")))?;
        tx.commit().map_err(StoreError::from)?;
        Ok(updated)
    }
}

impl Blackboard {
    pub fn get_ask(&self, ask_id: &str) -> Result<Option<ProcessAskRecord>, BoardError> {
        fetch_ask(&self.conn, ask_id)
    }

    pub fn list_asks(
        &self,
        goal_id: &GoalId,
        open_only: bool,
    ) -> Result<Vec<ProcessAskRecord>, BoardError> {
        require_goal(&self.conn, goal_id)?;
        let filter = if open_only {
            "AND status = 'OPEN' "
        } else {
            ""
        };
        let sql = format!(
            "SELECT {ASK_COLS} FROM process_asks WHERE goal_id = ?1 {filter}\
             ORDER BY created_at ASC, rowid ASC;"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map([goal_id.as_str()], record::map_ask_row)
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        rows.into_iter()
            .map(|r| r.map_err(BoardError::from))
            .collect()
    }

    pub fn cancel_open_asks(&mut self, process_id: &ProcessId) -> Result<usize, BoardError> {
        require_process(&self.conn, process_id)?;
        let count = self
            .conn
            .execute(
                "UPDATE process_asks SET status = 'CANCELLED' \
                 WHERE from_process_id = ?1 AND status = 'OPEN';",
                [process_id.as_str()],
            )
            .map_err(StoreError::from)?;
        Ok(count)
    }
}
