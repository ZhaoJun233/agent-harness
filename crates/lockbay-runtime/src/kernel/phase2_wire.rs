use super::wire::ProcessView;
use lockbay_store::ProcessAskRecord;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ForkWorkerRequest {
    pub prompt: String,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub model_name: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub custom_cmd: Option<String>,
    #[serde(default)]
    pub summary_context: Option<String>,
    #[serde(default)]
    pub max_exec_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SpawnProbeRequest {
    pub prompt: String,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub model_name: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub custom_cmd: Option<String>,
    #[serde(default)]
    pub summary_context: Option<String>,
    #[serde(default)]
    pub max_exec_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AwaitProcessesRequest {
    pub process_ids: Vec<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AwaitProcessesResponse {
    pub completed: bool,
    pub timed_out: bool,
    pub processes: Vec<ProcessView>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AskParentRequest {
    pub question: String,
    #[serde(default)]
    pub escalate_to_user: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ReplyAskRequest {
    pub ask_id: String,
    #[serde(default)]
    pub answer: Option<String>,
    #[serde(default)]
    pub escalate_to_user: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DesktopReplyAskRequest {
    pub answer: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProcessAskView {
    pub ask_id: String,
    pub goal_id: String,
    pub from_process_id: String,
    pub to_process_id: Option<String>,
    pub question: String,
    pub answer: Option<String>,
    pub escalated_to_user: bool,
    pub status: String,
    pub created_at: String,
    pub answered_at: Option<String>,
}

impl From<ProcessAskRecord> for ProcessAskView {
    fn from(rec: ProcessAskRecord) -> Self {
        Self {
            ask_id: rec.ask_id,
            goal_id: rec.goal_id.to_string(),
            from_process_id: rec.from_process_id.to_string(),
            to_process_id: rec.to_process_id.map(|id| id.to_string()),
            question: super::redaction::redact_text(&rec.question),
            answer: rec.answer.map(|s| super::redaction::redact_text(&s)),
            escalated_to_user: rec.escalated_to_user,
            status: rec.status.as_str().into(),
            created_at: rec.created_at,
            answered_at: rec.answered_at,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ProcessMessageRequest {
    pub content: String,
}
