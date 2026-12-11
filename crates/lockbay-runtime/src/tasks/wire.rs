use lockbay_store::{DesignAssets as StoreDesignAssets, TaskRecord, TaskStatus as StoreTaskStatus};
use schemars::JsonSchema;
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TaskStatus {
    Pending,
    Running,
    WaitingApproval,
    Verifying,
    Completed,
    Failed,
}

impl From<StoreTaskStatus> for TaskStatus {
    fn from(status: StoreTaskStatus) -> Self {
        match status {
            StoreTaskStatus::Pending => Self::Pending,
            StoreTaskStatus::Running => Self::Running,
            StoreTaskStatus::WaitingApproval => Self::WaitingApproval,
            StoreTaskStatus::Verifying => Self::Verifying,
            StoreTaskStatus::Completed => Self::Completed,
            StoreTaskStatus::Failed => Self::Failed,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
pub struct DesignAssets {
    pub note: String,
    pub screenshot: Option<String>,
}

impl From<StoreDesignAssets> for DesignAssets {
    fn from(assets: StoreDesignAssets) -> Self {
        Self {
            note: assets.note,
            screenshot: assets.screenshot,
        }
    }
}

impl From<DesignAssets> for StoreDesignAssets {
    fn from(assets: DesignAssets) -> Self {
        Self {
            note: assets.note,
            screenshot: assets.screenshot,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
pub struct TaskSpec {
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

impl From<TaskRecord> for TaskSpec {
    fn from(r: TaskRecord) -> Self {
        Self {
            task_id: r.task_id,
            title: r.title,
            prompt: r.prompt,
            design_assets: r.design_assets.map(DesignAssets::from),
            verify_cmd: r.verify_cmd,
            depends_on: r.depends_on,
            status: r.status.into(),
            assigned_agent_id: r.assigned_agent_id,
            worktree_id: r.worktree_id,
            worktree_path: r.worktree_path,
            base_commit: r.base_commit,
            snapshot_commit: r.snapshot_commit,
            attempt_count: r.attempt_count,
            summary_result: r.summary_result,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
pub struct DeletedTask {
    pub task_id: String,
    pub deleted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
pub struct TaskLog {
    pub task_id: String,
    pub log: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TaskDeletedPayload {
    pub task_id: String,
}

pub struct CreateTask {
    pub title: String,
    pub prompt: String,
    pub design_assets: Option<DesignAssets>,
    pub verify_cmd: Option<String>,
    pub depends_on: Vec<String>,
}

pub enum VerifyCmdPatch {
    Keep,
    Set(Option<String>),
}

pub struct RetryTask {
    pub prompt: Option<String>,
    pub verify_cmd: VerifyCmdPatch,
}
