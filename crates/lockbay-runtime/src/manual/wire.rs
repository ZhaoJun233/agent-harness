use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Preset {
    Claude,
    Codex,
    Gemini,
    #[default]
    Shell,
    Custom,
}
impl Preset {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
            Self::Shell => "shell",
            Self::Custom => "custom",
        }
    }
}

#[derive(Clone, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Start {
    pub preset_id: Preset,
    pub custom_cmd: Option<String>,
    pub use_worktree: bool,
    pub verify_cmd: Option<String>,
}
impl Default for Start {
    fn default() -> Self {
        Self {
            preset_id: Preset::Shell,
            custom_cmd: None,
            use_worktree: true,
            verify_cmd: None,
        }
    }
}

#[derive(Clone, Serialize, JsonSchema)]
pub struct Killed {
    pub agent_id: String,
    pub killed: bool,
}
#[derive(Clone, Serialize, JsonSchema)]
pub struct Approval {
    pub request_id: String,
    pub agent_id: String,
    pub task_id: Option<String>,
    pub action_type: String,
    pub command: String,
    pub cwd: String,
    pub reason: String,
    pub approved: Option<bool>,
    pub allow_task_similar: bool,
    pub created_at: String,
}
#[derive(Deserialize, JsonSchema)]
pub struct Decision {
    pub approved: bool,
    #[serde(default)]
    pub allow_task_similar: bool,
}
#[derive(Clone)]
pub enum Notice {
    Task(Box<crate::tasks::TaskSpec>),
    Slot(crate::AgentSlot),
    Required(Approval),
    Resolved(Approval),
}
