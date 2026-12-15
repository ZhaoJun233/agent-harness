use super::{
    phase2_wire::ProcessAskView,
    phase2b_wire::VerdictView,
    wire::{GoalView, ProcessView},
};
use lockbay_store::{TranscriptEvent, usage::Usage};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TranscriptEventView {
    pub goal_id: String,
    pub seq: i64,
    pub process_id: String,
    pub kind: String,
    pub payload: Value,
    pub created_at: String,
}

impl From<TranscriptEvent> for TranscriptEventView {
    fn from(ev: TranscriptEvent) -> Self {
        let payload = match serde_json::from_str(&ev.payload_json) {
            Ok(val) => val,
            Err(_) => Value::String(ev.payload_json),
        };
        Self {
            goal_id: ev.goal_id.to_string(),
            seq: ev.seq,
            process_id: ev.process_id.to_string(),
            kind: ev.kind.as_str().into(),
            payload,
            created_at: ev.created_at,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct ProcessLogView {
    pub process_id: String,
    pub content: String,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct ProcessReviewView {
    pub process_id: String,
    pub content: String,
    pub truncated: bool,
    pub exit_summary: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct ProcessUsageView {
    pub process_id: String,
    pub goal_id: String,
    pub tokens: Option<i64>,
    pub costs: BTreeMap<String, i64>,
    pub requests: i64,
    pub missing_tokens: i64,
    pub missing_cost: i64,
}

impl ProcessUsageView {
    pub fn from_usage(process_id: String, goal_id: String, usage: Usage) -> Self {
        let costs = usage
            .costs
            .into_iter()
            .map(|(k, v)| (k, i64::try_from(v).unwrap_or(i64::MAX)))
            .collect();
        Self {
            process_id,
            goal_id,
            tokens: usage.tokens.map(|v| i64::try_from(v).unwrap_or(i64::MAX)),
            costs,
            requests: usage.requests,
            missing_tokens: usage.missing_tokens,
            missing_cost: usage.missing_cost,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct McpListRequest {
    pub server_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct McpCallBody {
    pub server_id: String,
    pub tool_name: String,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ReapRequest {
    #[serde(default)]
    pub exit_summary: Option<String>,
    #[serde(default)]
    pub failed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KernelNotice {
    GoalUpdated {
        workspace_id: String,
        payload: GoalView,
    },
    ProcessUpdated {
        workspace_id: String,
        payload: ProcessView,
    },
    ProcessReaped {
        workspace_id: String,
        payload: ProcessView,
    },
    ProcessAskRequired {
        workspace_id: String,
        payload: ProcessAskView,
    },
    ReviewCompleted {
        workspace_id: String,
        payload: VerdictView,
    },
}
