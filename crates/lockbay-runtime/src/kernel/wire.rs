use lockbay_store::{
    GoalRecord, ProcessRecord,
    usage::{Charge, Limits},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ChargeDto {
    pub currency: String,
    pub minor: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct LimitsDto {
    pub tokens: Option<i64>,
    pub cost: Option<ChargeDto>,
}

impl From<&Limits> for LimitsDto {
    fn from(value: &Limits) -> Self {
        Self {
            tokens: value.tokens,
            cost: value.cost.as_ref().map(|c| ChargeDto {
                currency: c.currency.clone(),
                minor: c.minor,
            }),
        }
    }
}

impl From<&LimitsDto> for Limits {
    fn from(value: &LimitsDto) -> Self {
        Self {
            tokens: value.tokens,
            cost: value.cost.as_ref().map(|c| Charge {
                currency: c.currency.clone(),
                minor: c.minor,
            }),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CreateGoalRequest {
    pub title: String,
    pub prompt: String,
    #[serde(default = "default_preset")]
    pub preset_id: String,
    #[serde(default)]
    pub model_name: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub custom_cmd: Option<String>,
    #[serde(default = "default_permission")]
    pub permission_mode: String,
    #[serde(default = "default_isolation")]
    pub isolation_mode: String,
    #[serde(default)]
    pub reference_dirs: Vec<String>,
    #[serde(default)]
    pub usage_limits: Option<LimitsDto>,
    #[serde(default)]
    pub max_turns: Option<u32>,
    #[serde(default)]
    pub context_threshold_pct: Option<u8>,
    #[serde(default)]
    pub max_exec_ms: Option<u64>,
}

fn default_preset() -> String {
    "claude".into()
}
fn default_permission() -> String {
    "auto".into()
}
fn default_isolation() -> String {
    "worktree".into()
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GoalMessageRequest {
    pub content: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct UpdatePermissionRequest {
    pub permission_mode: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GoalView {
    pub goal_id: String,
    pub workspace_id: String,
    pub title: String,
    pub prompt: String,
    pub state: String,
    pub permission_mode: String,
    pub isolation_mode: String,
    pub generation: u32,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub reference_dirs: Vec<String>,
    pub usage_limits: LimitsDto,
    pub root_process_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl GoalView {
    pub fn from_record(rec: GoalRecord, root_process_id: Option<String>) -> Self {
        Self {
            goal_id: rec.goal_id.to_string(),
            workspace_id: rec.workspace_id,
            title: super::redaction::redact_text(&rec.title),
            prompt: super::redaction::redact_text(&rec.prompt),
            state: rec.state.as_str().into(),
            permission_mode: rec.permission_mode.as_str().into(),
            isolation_mode: rec.isolation_mode.as_str().into(),
            generation: rec.generation,
            model_name: rec.model_name,
            reasoning_effort: rec.reasoning_effort,
            reference_dirs: rec
                .reference_dirs
                .into_iter()
                .map(|d| super::redaction::redact_text(&d))
                .collect(),
            usage_limits: LimitsDto::from(&rec.usage_limits),
            root_process_id,
            created_at: rec.created_at,
            updated_at: rec.updated_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProcessView {
    pub process_id: String,
    pub goal_id: String,
    pub parent_id: Option<String>,
    pub kind: String,
    pub state: String,
    pub isolation_mode: String,
    pub context_mode: String,
    pub cap_mask: u32,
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

impl From<ProcessRecord> for ProcessView {
    fn from(rec: ProcessRecord) -> Self {
        Self {
            process_id: rec.process_id.to_string(),
            goal_id: rec.goal_id.to_string(),
            parent_id: rec.parent_id.map(|id| id.to_string()),
            kind: rec.kind.as_str().into(),
            state: rec.state.as_str().into(),
            isolation_mode: rec.isolation_mode.as_str().into(),
            context_mode: rec.context_mode.as_str().into(),
            cap_mask: rec.cap_mask.bits(),
            depth: rec.depth,
            generation: rec.generation,
            preset_id: rec.preset_id,
            model_name: rec.model_name,
            reasoning_effort: rec.reasoning_effort,
            worktree_path: rec.worktree_path,
            snapshot_commit: rec.snapshot_commit,
            exit_summary: rec.exit_summary.map(|s| super::redaction::redact_text(&s)),
            created_at: rec.created_at,
            updated_at: rec.updated_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AgentOsPresetView {
    pub preset_id: String,
    pub label: String,
    pub executable: String,
    pub available: bool,
    pub resolved_path: Option<String>,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub default_cli_model: Option<String>,
    pub supported_reasoning_efforts: Vec<String>,
}

impl AgentOsPresetView {
    pub fn list() -> Vec<Self> {
        crate::discovery::cli_presets()
            .into_iter()
            .map(|p| {
                let (model_name, reasoning_effort) =
                    super::model::default_preset_model(p.preset_id);
                let default_cli_model =
                    super::model::default_cli_model(p.preset_id).map(str::to_owned);
                let supported = super::provider::supported_efforts(p.preset_id);
                Self {
                    preset_id: p.preset_id.to_owned(),
                    label: p.label.to_owned(),
                    executable: p.executable,
                    available: p.available,
                    resolved_path: p.resolved_path,
                    model_name,
                    reasoning_effort,
                    default_cli_model,
                    supported_reasoning_efforts: supported,
                }
            })
            .collect()
    }
}
