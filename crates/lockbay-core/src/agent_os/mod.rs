mod events;
mod policy;
mod state;

use crate::{InvalidId, SafeId};
use alloc::string::String;
use core::{fmt, str::FromStr};
use serde::{Deserialize, Serialize};

pub use events::{ReviewFinding, ReviewVerdict, ReviewVerdictStatus, TranscriptKind};
pub use policy::{CapMask, CommandDecision, PermissionMode};
pub use state::{
    GoalState, GoalTransitionError, ProcessState, ProcessTransitionError, transition_goal_state,
    transition_process_state,
};

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("invalid {kind} value: '{value}'")]
pub struct InvalidAgentOsValue {
    pub kind: &'static str,
    pub value: String,
}

impl InvalidAgentOsValue {
    pub(crate) fn new(kind: &'static str, value: &str) -> Self {
        Self {
            kind,
            value: value.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct GoalId(SafeId);

impl GoalId {
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    pub fn as_safe_id(&self) -> &SafeId {
        &self.0
    }
}

impl From<SafeId> for GoalId {
    fn from(id: SafeId) -> Self {
        Self(id)
    }
}

impl FromStr for GoalId {
    type Err = InvalidId;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        Ok(Self(raw.parse()?))
    }
}

impl fmt::Display for GoalId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ProcessId(SafeId);

impl ProcessId {
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    pub fn as_safe_id(&self) -> &SafeId {
        &self.0
    }
}

impl From<SafeId> for ProcessId {
    fn from(id: SafeId) -> Self {
        Self(id)
    }
}

impl FromStr for ProcessId {
    type Err = InvalidId;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        Ok(Self(raw.parse()?))
    }
}

impl fmt::Display for ProcessId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProcessKind {
    Root,
    Worker,
    Probe,
    Reviewer,
}

impl ProcessKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Root => "root",
            Self::Worker => "worker",
            Self::Probe => "probe",
            Self::Reviewer => "reviewer",
        }
    }

    pub const fn default_cap_mask(self) -> CapMask {
        CapMask::for_kind(self)
    }

    pub const fn default_isolation(self) -> IsolationMode {
        match self {
            Self::Root | Self::Worker => IsolationMode::Worktree,
            Self::Probe | Self::Reviewer => IsolationMode::SharedReadOnly,
        }
    }

    pub const fn default_context_mode(self) -> ContextMode {
        match self {
            Self::Root => ContextMode::Persistent,
            Self::Worker | Self::Probe => ContextMode::Inherit,
            Self::Reviewer => ContextMode::Fresh,
        }
    }

    pub const fn is_read_only(self) -> bool {
        matches!(self, Self::Probe | Self::Reviewer)
    }
}

impl fmt::Display for ProcessKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ProcessKind {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "root" => Ok(Self::Root),
            "worker" => Ok(Self::Worker),
            "probe" => Ok(Self::Probe),
            "reviewer" => Ok(Self::Reviewer),
            _ => Err(InvalidAgentOsValue::new("process_kind", raw)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IsolationMode {
    SharedReadOnly,
    SharedReadWrite,
    Worktree,
}

impl IsolationMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SharedReadOnly => "shared_read_only",
            Self::SharedReadWrite => "shared_read_write",
            Self::Worktree => "worktree",
        }
    }
}

impl fmt::Display for IsolationMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for IsolationMode {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "shared_read_only" => Ok(Self::SharedReadOnly),
            "shared_read_write" => Ok(Self::SharedReadWrite),
            "worktree" => Ok(Self::Worktree),
            _ => Err(InvalidAgentOsValue::new("isolation_mode", raw)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextMode {
    Persistent,
    Inherit,
    Fresh,
}

impl ContextMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Persistent => "persistent",
            Self::Inherit => "inherit",
            Self::Fresh => "fresh",
        }
    }
}

impl fmt::Display for ContextMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ContextMode {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "persistent" => Ok(Self::Persistent),
            "inherit" => Ok(Self::Inherit),
            "fresh" => Ok(Self::Fresh),
            _ => Err(InvalidAgentOsValue::new("context_mode", raw)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_reuse_safe_id_rules_and_reject_reserved_names() {
        assert!("goal-01j".parse::<GoalId>().is_ok());
        assert!("proc_01".parse::<ProcessId>().is_ok());
        assert!("CON".parse::<GoalId>().is_err());
        assert!("../escape".parse::<ProcessId>().is_err());
        assert!("".parse::<GoalId>().is_err());
    }

    #[test]
    fn process_kind_defaults_match_capability_boundaries() {
        assert_eq!(
            ProcessKind::Root.default_isolation(),
            IsolationMode::Worktree
        );
        assert_eq!(
            ProcessKind::Root.default_context_mode(),
            ContextMode::Persistent
        );
        assert!(!ProcessKind::Root.is_read_only());

        assert_eq!(
            ProcessKind::Worker.default_isolation(),
            IsolationMode::Worktree
        );
        assert_eq!(
            ProcessKind::Worker.default_context_mode(),
            ContextMode::Inherit
        );
        assert!(!ProcessKind::Worker.is_read_only());

        assert_eq!(
            ProcessKind::Probe.default_isolation(),
            IsolationMode::SharedReadOnly
        );
        assert_eq!(
            ProcessKind::Probe.default_context_mode(),
            ContextMode::Inherit
        );
        assert!(ProcessKind::Probe.is_read_only());

        assert_eq!(
            ProcessKind::Reviewer.default_isolation(),
            IsolationMode::SharedReadOnly
        );
        assert_eq!(
            ProcessKind::Reviewer.default_context_mode(),
            ContextMode::Fresh
        );
        assert!(ProcessKind::Reviewer.is_read_only());
    }
}
