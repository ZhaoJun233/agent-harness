use schemars::JsonSchema;
use serde::Serialize;

#[derive(Serialize, JsonSchema)]
pub struct DiffFile {
    pub path: String,
    pub additions: usize,
    pub deletions: usize,
    pub status: &'static str,
}
#[derive(Serialize, JsonSchema)]
pub struct Diff {
    pub worktree_id: String,
    pub base_commit: Option<String>,
    pub diff: String,
    pub files: Vec<DiffFile>,
}
#[derive(Serialize, JsonSchema)]
pub struct Merged {
    pub worktree_id: String,
    pub merged: bool,
    pub target_branch: String,
    pub merge_commit: Option<String>,
    pub detail: String,
}
#[derive(Serialize, JsonSchema)]
pub struct Removed {
    pub worktree_id: String,
    pub removed: bool,
}
