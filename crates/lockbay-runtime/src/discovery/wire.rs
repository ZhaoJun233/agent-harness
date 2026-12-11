use schemars::JsonSchema;
use serde::Serialize;

#[derive(Debug, Serialize, JsonSchema)]
pub struct DirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_git_repo: bool,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct Browse {
    pub current_path: String,
    pub parent_path: Option<String>,
    pub drives: Vec<String>,
    pub entries: Vec<DirectoryEntry>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct Preset {
    pub preset_id: &'static str,
    pub label: &'static str,
    pub executable: String,
    pub available: bool,
    pub resolved_path: Option<String>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct LocalPort {
    pub port: u16,
    pub url: String,
    pub label: &'static str,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct PortList {
    pub ports: Vec<LocalPort>,
}

#[derive(Debug, Default, Serialize, JsonSchema)]
pub struct BrowserStatus {
    pub available: bool,
    pub browser_name: Option<&'static str>,
    pub executable_path: Option<String>,
}
