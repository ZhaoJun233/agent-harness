use crate::StoreError;
use rusqlite::Row;
use serde::{Deserialize, Serialize};
use std::io;

#[derive(Debug, thiserror::Error)]
pub enum BoardError {
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    Conflict(String),
    #[error(transparent)]
    Store(#[from] StoreError),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TaskStatus {
    Pending,
    Running,
    WaitingApproval,
    Verifying,
    Completed,
    Failed,
}

impl TaskStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Running => "RUNNING",
            Self::WaitingApproval => "WAITING_APPROVAL",
            Self::Verifying => "VERIFYING",
            Self::Completed => "COMPLETED",
            Self::Failed => "FAILED",
        }
    }

    pub fn is_active(&self) -> bool {
        matches!(
            self,
            Self::Running | Self::WaitingApproval | Self::Verifying
        )
    }

    pub(crate) fn parse(raw: &str) -> Result<Self, StoreError> {
        match raw {
            "PENDING" => Ok(Self::Pending),
            "RUNNING" => Ok(Self::Running),
            "WAITING_APPROVAL" => Ok(Self::WaitingApproval),
            "VERIFYING" => Ok(Self::Verifying),
            "COMPLETED" => Ok(Self::Completed),
            "FAILED" => Ok(Self::Failed),
            _ => Err(io::Error::other(format!("invalid task status: {raw}")).into()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesignAssets {
    pub note: String,
    pub screenshot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskRecord {
    pub task_id: String,
    pub title: String,
    pub prompt: String,
    pub design_assets: Option<DesignAssets>,
    pub verify_cmd: Option<String>,
    pub depends_on: Vec<String>,
    pub status: TaskStatus,
    pub assigned_agent_id: Option<String>,
    pub worktree_id: Option<String>,
    pub worktree_path: Option<String>,
    pub base_commit: Option<String>,
    pub snapshot_commit: Option<String>,
    pub attempt_count: i64,
    pub summary_result: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub struct NewTask {
    pub task_id: String,
    pub title: String,
    pub prompt: String,
    pub design_assets: Option<DesignAssets>,
    pub verify_cmd: Option<String>,
    pub depends_on: Vec<String>,
}

pub struct RetryPatch {
    pub prompt: String,
    pub verify_cmd: Option<String>,
}

pub(crate) fn map_row(row: &Row<'_>) -> rusqlite::Result<Result<TaskRecord, StoreError>> {
    let design_raw: Option<String> = row.get(3)?;
    let deps_raw: String = row.get(5)?;
    let status_raw: String = row.get(6)?;
    let record = (|| -> Result<TaskRecord, StoreError> {
        let design_assets = design_raw
            .filter(|s| !s.is_empty())
            .map(|s| serde_json::from_str(&s))
            .transpose()?;
        let depends_on: Vec<String> = serde_json::from_str(&deps_raw)?;
        let status = TaskStatus::parse(&status_raw)?;
        Ok(TaskRecord {
            task_id: row.get(0)?,
            title: row.get(1)?,
            prompt: row.get(2)?,
            design_assets,
            verify_cmd: row.get(4)?,
            depends_on,
            status,
            assigned_agent_id: row.get(7)?,
            worktree_id: row.get(8)?,
            worktree_path: row.get(9)?,
            base_commit: row.get(10)?,
            snapshot_commit: row.get(11)?,
            attempt_count: row.get(12)?,
            summary_result: row.get(13)?,
            created_at: row.get(14)?,
            updated_at: row.get(15)?,
        })
    })();
    Ok(record)
}
