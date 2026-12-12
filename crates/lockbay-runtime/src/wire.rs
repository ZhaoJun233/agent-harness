use schemars::JsonSchema;
use serde::Serialize;

#[derive(Clone, Serialize, JsonSchema)]
pub struct MetadataVersion {
    #[schemars(regex(pattern = "^[0-9a-f]{32}$"))]
    pub instance: String,
    #[schemars(range(min = 1, max = 9007199254740991_u64))]
    pub mount: u64,
    #[schemars(range(min = 1, max = 9007199254740991_u64))]
    pub sequence: u64,
}

#[derive(Clone, Serialize, JsonSchema)]
pub struct Metadata {
    pub workspace_id: String,
    pub repo_root: String,
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub is_git_repo: bool,
    pub metadata_version: MetadataVersion,
}

#[derive(Clone, Serialize, JsonSchema)]
pub struct WorkspaceInfo {
    #[serde(flatten)]
    pub meta: Metadata,
    pub recent_workspaces: Vec<String>,
}

#[derive(Clone, Serialize, JsonSchema)]
pub struct Summary {
    #[serde(flatten)]
    pub meta: Metadata,
    pub active_agents: usize,
    pub orchestrator_running: bool,
    pub pending_approvals: usize,
}

#[derive(Clone, Serialize, JsonSchema)]
pub struct Snapshot {
    pub workspaces: Vec<Summary>,
    pub active_workspace_id: Option<String>,
    pub recent_workspaces: Vec<String>,
    pub revision: u64,
}

#[derive(Serialize, JsonSchema)]
pub struct Health {
    pub status: Healthy,
    pub app: CompatApp,
    pub workspaces_count: usize,
    pub total_active_agents: usize,
    pub active_workspace_id: Option<String>,
    pub active_workspace: Option<WorkspaceInfo>,
    pub parent_pid: Option<u32>,
}

#[derive(Serialize, JsonSchema)]
pub struct Closed {
    pub workspace_id: String,
    pub closed: bool,
    pub active_workspace_id: Option<String>,
}

#[derive(Serialize, JsonSchema)]
pub enum Healthy {
    #[serde(rename = "ok")]
    Ok,
}

#[derive(Clone, Copy, Serialize, JsonSchema)]
pub enum CompatApp {
    #[serde(rename = "agent-harness")]
    Harness,
    #[serde(rename = "lockbay")]
    Lockbay,
}
