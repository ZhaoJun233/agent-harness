use crate::{
    Blackboard, BoardError, StoreError,
    goals::{now_utc, parse_col, require_goal},
    processes::require_process,
};
use lockbay_core::{GoalId, ProcessId, TranscriptKind};
use rusqlite::{Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

const MAX_PAGE_LIMIT: u32 = 500;

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS process_transcript_events (
    goal_id TEXT NOT NULL REFERENCES goals(goal_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK(seq >= 1),
    process_id TEXT NOT NULL REFERENCES processes(process_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN (
        'text','thinking','tool_call','tool_result','diff','status','verdict','handoff'
    )),
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (goal_id, seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_transcript_proc ON process_transcript_events(process_id, seq);";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptEvent {
    pub goal_id: GoalId,
    pub seq: i64,
    pub process_id: ProcessId,
    pub kind: TranscriptKind,
    pub payload_json: String,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewTranscriptEvent {
    pub goal_id: GoalId,
    pub process_id: ProcessId,
    pub kind: TranscriptKind,
    pub payload_json: String,
}

fn map_event_row(row: &Row<'_>) -> rusqlite::Result<Result<TranscriptEvent, StoreError>> {
    let goal_id: String = row.get(0)?;
    let proc_id: String = row.get(2)?;
    let kind: String = row.get(3)?;
    let record = (|| -> Result<TranscriptEvent, StoreError> {
        Ok(TranscriptEvent {
            goal_id: parse_col(&goal_id, "goal_id")?,
            seq: row.get(1)?,
            process_id: parse_col(&proc_id, "process_id")?,
            kind: parse_col(&kind, "transcript_kind")?,
            payload_json: row.get(4)?,
            created_at: row.get(5)?,
        })
    })();
    Ok(record)
}

impl Blackboard {
    pub fn append_transcript(
        &mut self,
        event: &NewTranscriptEvent,
    ) -> Result<TranscriptEvent, BoardError> {
        serde_json::from_str::<serde_json::Value>(&event.payload_json).map_err(|err| {
            BoardError::Validation(format!("Invalid transcript payload JSON: {err}"))
        })?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let proc = require_process(&tx, &event.process_id)?;
        if proc.goal_id != event.goal_id {
            return Err(BoardError::Validation(
                "Transcript process_id must belong to goal_id".into(),
            ));
        }
        let next_seq: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM process_transcript_events WHERE goal_id = ?1;",
                [event.goal_id.as_str()],
                |row| row.get(0),
            )
            .map_err(StoreError::from)?;
        let now = now_utc(&tx)?;
        tx.execute(
            "INSERT INTO process_transcript_events (goal_id,seq,process_id,kind,payload_json,created_at) \
             VALUES (?1,?2,?3,?4,?5,?6);",
            params![
                event.goal_id.as_str(),
                next_seq,
                event.process_id.as_str(),
                event.kind.as_str(),
                event.payload_json,
                now,
            ],
        )
        .map_err(StoreError::from)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(TranscriptEvent {
            goal_id: event.goal_id.clone(),
            seq: next_seq,
            process_id: event.process_id.clone(),
            kind: event.kind,
            payload_json: event.payload_json.clone(),
            created_at: now,
        })
    }

    pub fn list_transcript_after(
        &self,
        goal_id: &GoalId,
        after_seq: i64,
        limit: u32,
    ) -> Result<Vec<TranscriptEvent>, BoardError> {
        if after_seq < 0 || limit == 0 {
            return Err(BoardError::Validation(
                "after_seq must be >= 0 and limit must be >= 1".into(),
            ));
        }
        require_goal(&self.conn, goal_id)?;
        let capped = i64::from(limit.min(MAX_PAGE_LIMIT));
        let mut stmt = self
            .conn
            .prepare(
                "SELECT goal_id,seq,process_id,kind,payload_json,created_at \
                 FROM process_transcript_events WHERE goal_id = ?1 AND seq > ?2 \
                 ORDER BY seq ASC LIMIT ?3;",
            )
            .map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params![goal_id.as_str(), after_seq, capped], map_event_row)
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        rows.into_iter()
            .map(|r| r.map_err(BoardError::from))
            .collect()
    }

    pub fn latest_transcript_seq(&self, goal_id: &GoalId) -> Result<i64, BoardError> {
        require_goal(&self.conn, goal_id)?;
        let seq: i64 = self
            .conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM process_transcript_events WHERE goal_id = ?1;",
                [goal_id.as_str()],
                |row| row.get(0),
            )
            .map_err(StoreError::from)?;
        Ok(seq)
    }
}
