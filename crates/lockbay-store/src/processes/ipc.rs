use super::{record, require_process};
use crate::{
    Blackboard, BoardError, StoreError,
    goals::{now_utc, require_goal},
};
use lockbay_core::{GoalId, ProcessId, ProcessKind};
use record::{NewProcessAsk, NewProcessVerdict, ProcessAskRecord, ProcessVerdictRecord};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

const VERDICT_COLS: &str = "verdict_id,goal_id,reviewer_process_id,target_process_id,status,\
summary,findings_json,snapshot_commit,created_at";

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
    pub fn record_verdict(
        &mut self,
        input: &NewProcessVerdict,
    ) -> Result<ProcessVerdictRecord, BoardError> {
        if input.verdict_id.trim().is_empty() || !input.verdict.is_valid() {
            return Err(BoardError::Validation(
                "Verdict requires non-empty id, summary, and findings for NEEDS_FIX".into(),
            ));
        }
        let findings_json =
            serde_json::to_string(&input.verdict.findings).map_err(StoreError::from)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let reviewer = require_process(&tx, &input.reviewer_process_id)?;
        if reviewer.goal_id != input.goal_id || reviewer.kind != ProcessKind::Reviewer {
            return Err(BoardError::Validation(
                "Only a reviewer process in the same goal can submit a verdict".into(),
            ));
        }
        if let Some(target_id) = &input.target_process_id {
            let target = require_process(&tx, target_id)?;
            if target.goal_id != input.goal_id {
                return Err(BoardError::Validation(
                    "Target process must belong to the same goal".into(),
                ));
            }
        }
        let now = now_utc(&tx)?;
        tx.execute(
            "INSERT INTO process_verdicts (verdict_id,goal_id,reviewer_process_id,\
             target_process_id,status,summary,findings_json,snapshot_commit,created_at) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9);",
            params![
                input.verdict_id,
                input.goal_id.as_str(),
                input.reviewer_process_id.as_str(),
                input.target_process_id.as_ref().map(ProcessId::as_str),
                input.verdict.status.as_str(),
                input.verdict.summary,
                findings_json,
                input.snapshot_commit,
                now,
            ],
        )
        .map_err(StoreError::from)?;
        let sql = format!("SELECT {VERDICT_COLS} FROM process_verdicts WHERE verdict_id = ?1;");
        let created = tx
            .query_row(&sql, [&input.verdict_id], record::map_verdict_row)
            .map_err(StoreError::from)??;
        tx.commit().map_err(StoreError::from)?;
        Ok(created)
    }

    pub fn list_verdicts(&self, goal_id: &GoalId) -> Result<Vec<ProcessVerdictRecord>, BoardError> {
        require_goal(&self.conn, goal_id)?;
        let sql = format!(
            "SELECT {VERDICT_COLS} FROM process_verdicts WHERE goal_id = ?1 \
             ORDER BY created_at ASC, rowid ASC;"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map([goal_id.as_str()], record::map_verdict_row)
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        rows.into_iter()
            .map(|r| r.map_err(BoardError::from))
            .collect()
    }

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
