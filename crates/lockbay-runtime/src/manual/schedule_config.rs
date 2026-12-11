use super::{E, Preset, Result, SafeId};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ScheduleConfig {
    pub agent_ids: Vec<String>,
    pub preset_id: Preset,
    pub custom_cmd: Option<String>,
    pub auto_fix: bool,
    pub task_timeout_sec: f64,
    pub verify_timeout_sec: f64,
}
impl Default for ScheduleConfig {
    fn default() -> Self {
        Self {
            agent_ids: vec!["agent-1".into(), "agent-2".into()],
            preset_id: Preset::Claude,
            custom_cmd: None,
            auto_fix: true,
            task_timeout_sec: 900.,
            verify_timeout_sec: 300.,
        }
    }
}
impl ScheduleConfig {
    pub(super) fn validate(&self) -> Result<()> {
        let invalid = |s: &str| E::Invalid(format!("body: Value error, {s}"));
        if !(1..=4).contains(&self.agent_ids.len()) {
            return Err(E::Invalid(
                "body.agent_ids: Expected between 1 and 4 slot identifiers".into(),
            ));
        }
        let mut seen = HashSet::new();
        for (i, raw) in self.agent_ids.iter().enumerate() {
            raw.parse::<SafeId>()
                .map_err(|e| E::Invalid(format!("body.agent_ids.{i}: {e}")))?;
            if !seen.insert(raw) {
                return Err(invalid("agent_ids must contain unique slot identifiers"));
            }
        }
        if self.preset_id == Preset::Shell {
            return Err(invalid(
                "Interactive 'shell' preset is for manual terminals only; use claude, codex, gemini, or custom for automated orchestration",
            ));
        }
        let has = self
            .custom_cmd
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        if (self.preset_id == Preset::Custom) != has {
            return Err(invalid(if has {
                "custom_cmd is only allowed when preset_id is 'custom'"
            } else {
                "custom_cmd is required when preset_id is 'custom'"
            }));
        }
        if self
            .custom_cmd
            .as_ref()
            .is_some_and(|s| s.chars().count() > 32768)
        {
            return Err(invalid("Command exceeds 32768 characters"));
        }
        if self
            .custom_cmd
            .as_deref()
            .is_some_and(lockbay_core::is_catastrophic_command)
        {
            return Err(E::Forbidden(super::risk::BLOCKED.into()));
        }
        for t in [self.task_timeout_sec, self.verify_timeout_sec] {
            if !t.is_finite() || t <= 0. || t > 86400. {
                return Err(invalid("Invalid task or verify timeout"));
            }
        }
        Ok(())
    }
}
#[derive(Serialize, JsonSchema)]
pub struct ScheduleState {
    pub orchestrator_running: bool,
    pub auto_fix_enabled: bool,
    pub active_agent_ids: Vec<String>,
}
