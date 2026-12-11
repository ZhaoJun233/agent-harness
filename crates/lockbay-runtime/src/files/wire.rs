use schemars::JsonSchema;
use serde::Serialize;

#[derive(Serialize, JsonSchema)]
pub struct Entry {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub size: u64,
    pub is_sensitive: bool,
    pub is_ignored: bool,
}
#[derive(Serialize, JsonSchema)]
pub struct Listing {
    pub root_label: String,
    pub worktree_id: Option<String>,
    pub current_rel_path: String,
    pub entries: Vec<Entry>,
}
#[derive(Serialize, JsonSchema)]
pub struct Preview {
    pub rel_path: String,
    pub worktree_id: Option<String>,
    pub size: u64,
    pub line_count: usize,
    pub is_binary: bool,
    pub redacted: bool,
    pub truncated: bool,
    pub language_hint: &'static str,
    pub content: Option<String>,
    pub etag: Option<String>,
    pub mtime_ns: Option<i64>,
    pub editable: bool,
    pub readonly_reason: Option<&'static str>,
}
pub struct Edit {
    pub content: String,
    pub expected_etag: Option<String>,
    pub force_overwrite: bool,
}
#[derive(Serialize, JsonSchema)]
pub struct Written {
    pub rel_path: String,
    pub worktree_id: Option<String>,
    pub size: u64,
    pub line_count: usize,
    pub etag: String,
    pub mtime_ns: i64,
}
