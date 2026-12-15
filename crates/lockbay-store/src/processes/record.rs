use crate::{StoreError, goals::parse_col};
use lockbay_core::{
    CapMask, ContextMode, GoalId, IsolationMode, ProcessId, ProcessKind, ProcessState,
    ReviewFinding, ReviewVerdict, ReviewVerdictStatus,
};
use rusqlite::Row;
use serde::{Deserialize, Serialize};
use std::io;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AskStatus {
    Open,
    Answered,
    Cancelled,
}

impl AskStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "OPEN",
            Self::Answered => "ANSWERED",
            Self::Cancelled => "CANCELLED",
        }
    }

    pub(crate) fn parse(raw: &str) -> Result<Self, StoreError> {
        match raw {
            "OPEN" => Ok(Self::Open),
            "ANSWERED" => Ok(Self::Answered),
            "CANCELLED" => Ok(Self::Cancelled),
            _ => Err(io::Error::other(format!("invalid ask status: {raw}")).into()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessRecord {
    pub process_id: ProcessId,
    pub goal_id: GoalId,
    pub parent_id: Option<ProcessId>,
    pub kind: ProcessKind,
    pub state: ProcessState,
    pub isolation_mode: IsolationMode,
    pub context_mode: ContextMode,
    pub cap_mask: CapMask,
    pub depth: u32,
    pub generation: u32,
    pub preset_id: String,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub worktree_path: Option<String>,
    pub snapshot_commit: Option<String>,
    pub exit_summary: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewProcess {
    pub process_id: ProcessId,
    pub goal_id: GoalId,
    pub parent_id: Option<ProcessId>,
    pub kind: ProcessKind,
    pub isolation_mode: IsolationMode,
    pub context_mode: ContextMode,
    pub cap_mask: CapMask,
    pub depth: u32,
    pub generation: u32,
    pub preset_id: String,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub worktree_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessStatePatch {
    pub next_state: ProcessState,
    pub worktree_path: Option<String>,
    pub snapshot_commit: Option<String>,
    pub exit_summary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessVerdictRecord {
    pub verdict_id: String,
    pub goal_id: GoalId,
    pub reviewer_process_id: ProcessId,
    pub target_process_id: Option<ProcessId>,
    pub verdict: ReviewVerdict,
    pub snapshot_commit: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewProcessVerdict {
    pub verdict_id: String,
    pub goal_id: GoalId,
    pub reviewer_process_id: ProcessId,
    pub target_process_id: Option<ProcessId>,
    pub verdict: ReviewVerdict,
    pub snapshot_commit: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessAskRecord {
    pub ask_id: String,
    pub goal_id: GoalId,
    pub from_process_id: ProcessId,
    pub to_process_id: Option<ProcessId>,
    pub question: String,
    pub answer: Option<String>,
    pub escalated_to_user: bool,
    pub status: AskStatus,
    pub created_at: String,
    pub answered_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewProcessAsk {
    pub ask_id: String,
    pub goal_id: GoalId,
    pub from_process_id: ProcessId,
    pub to_process_id: Option<ProcessId>,
    pub question: String,
}

pub(crate) fn map_process_row(
    row: &Row<'_>,
) -> rusqlite::Result<Result<ProcessRecord, StoreError>> {
    let proc_id: String = row.get(0)?;
    let goal_id: String = row.get(1)?;
    let parent_id: Option<String> = row.get(2)?;
    let kind: String = row.get(3)?;
    let state: String = row.get(4)?;
    let iso: String = row.get(5)?;
    let ctx: String = row.get(6)?;
    let mask_raw: i64 = row.get(7)?;
    let depth_raw: i64 = row.get(8)?;
    let gen_raw: i64 = row.get(9)?;
    let record = (|| -> Result<ProcessRecord, StoreError> {
        let mask_u32 =
            u32::try_from(mask_raw).map_err(|_| io::Error::other("invalid cap_mask integer"))?;
        Ok(ProcessRecord {
            process_id: parse_col(&proc_id, "process_id")?,
            goal_id: parse_col(&goal_id, "goal_id")?,
            parent_id: parent_id
                .as_deref()
                .map(|v| parse_col(v, "parent_id"))
                .transpose()?,
            kind: parse_col(&kind, "process_kind")?,
            state: parse_col(&state, "process_state")?,
            isolation_mode: parse_col(&iso, "isolation_mode")?,
            context_mode: parse_col(&ctx, "context_mode")?,
            cap_mask: CapMask::from_bits_truncate(mask_u32),
            depth: u32::try_from(depth_raw).map_err(|_| io::Error::other("invalid depth"))?,
            generation: u32::try_from(gen_raw)
                .map_err(|_| io::Error::other("invalid generation"))?,
            preset_id: row.get(10)?,
            model_name: row.get(11)?,
            reasoning_effort: row.get(12)?,
            worktree_path: row.get(13)?,
            snapshot_commit: row.get(14)?,
            exit_summary: row.get(15)?,
            created_at: row.get(16)?,
            updated_at: row.get(17)?,
        })
    })();
    Ok(record)
}

pub(crate) fn map_verdict_row(
    row: &Row<'_>,
) -> rusqlite::Result<Result<ProcessVerdictRecord, StoreError>> {
    let goal_id: String = row.get(1)?;
    let reviewer: String = row.get(2)?;
    let target: Option<String> = row.get(3)?;
    let status: String = row.get(4)?;
    let findings_raw: String = row.get(6)?;
    let record = (|| -> Result<ProcessVerdictRecord, StoreError> {
        let status: ReviewVerdictStatus = parse_col(&status, "verdict_status")?;
        let findings: Vec<ReviewFinding> = serde_json::from_str(&findings_raw)?;
        Ok(ProcessVerdictRecord {
            verdict_id: row.get(0)?,
            goal_id: parse_col(&goal_id, "goal_id")?,
            reviewer_process_id: parse_col(&reviewer, "reviewer_process_id")?,
            target_process_id: target
                .as_deref()
                .map(|v| parse_col(v, "target_process_id"))
                .transpose()?,
            verdict: ReviewVerdict {
                status,
                summary: row.get(5)?,
                findings,
            },
            snapshot_commit: row.get(7)?,
            created_at: row.get(8)?,
        })
    })();
    Ok(record)
}

pub(crate) fn map_ask_row(row: &Row<'_>) -> rusqlite::Result<Result<ProcessAskRecord, StoreError>> {
    let goal_id: String = row.get(1)?;
    let from: String = row.get(2)?;
    let to: Option<String> = row.get(3)?;
    let escalated: i64 = row.get(6)?;
    let status: String = row.get(7)?;
    let record = (|| -> Result<ProcessAskRecord, StoreError> {
        Ok(ProcessAskRecord {
            ask_id: row.get(0)?,
            goal_id: parse_col(&goal_id, "goal_id")?,
            from_process_id: parse_col(&from, "from_process_id")?,
            to_process_id: to
                .as_deref()
                .map(|v| parse_col(v, "to_process_id"))
                .transpose()?,
            question: row.get(4)?,
            answer: row.get(5)?,
            escalated_to_user: escalated != 0,
            status: AskStatus::parse(&status)?,
            created_at: row.get(8)?,
            answered_at: row.get(9)?,
        })
    })();
    Ok(record)
}
