use super::{
    GateDecision, PathScope, PolicyContext, PolicyGate,
    command_inspect::{extract_path_token, looks_like_path},
};
use crate::artifacts::{ArtifactError, Result};
use lockbay_core::{
    CapMask, CommandRisk, IsolationMode, PermissionMode, ProcessKind, review_command,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::path::Path;
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SimulationRequest {
    pub ws_id: String,
    command: String,
    #[schemars(with = "String")]
    permission_mode: PermissionMode,
}
#[derive(Serialize, JsonSchema)]
pub struct Simulation {
    risk_level: &'static str,
    needs_context: bool,
    reason: &'static str,
    authorized: bool,
}
impl Simulation {
    fn result(risk_level: &'static str, needs_context: bool, reason: &'static str) -> Self {
        Self {
            risk_level,
            needs_context,
            reason,
            authorized: false,
        }
    }
}
// Keep this list literal: unrecognised arguments still need runtime inspection.
fn static_read_only(cmd: &str) -> bool {
    let mut words = cmd.split_ascii_whitespace();
    if cmd.chars().any(char::is_control) {
        return false;
    }
    match words.next() {
        Some("pwd") => words.next().is_none(),
        Some("git") => words.next() == Some("status") && words.next().is_none(),
        Some("echo") => words.all(|word| {
            word.chars()
                .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-' | '.'))
        }),
        _ => false,
    }
}

impl SimulationRequest {
    pub fn evaluate(self, root: &Path) -> Result<Simulation> {
        let cmd = &self.command;
        if cmd.trim().is_empty() || cmd.len() > 4096 || cmd.contains('\0') {
            return Err(ArtifactError::Invalid("Invalid command".into()));
        }
        let risk = review_command(cmd);
        if matches!(risk, CommandRisk::Blocked) {
            return Ok(Simulation::result(
                "BLOCKED",
                false,
                "Permanent policy restriction",
            ));
        }
        let inspect = matches!(risk, CommandRisk::Inspect(_));
        // Never resolve command-supplied paths against the host for a hypothetical worktree.
        if let CommandRisk::Inspect(words) = &risk
            && words
                .iter()
                .map(|w| extract_path_token(w))
                .any(|t| looks_like_path(t) || t.starts_with('~'))
        {
            return Ok(Simulation::result(
                "NEEDS_CONTEXT",
                true,
                "Runtime path scope required",
            ));
        }
        let ctx = PolicyContext {
            kind: ProcessKind::Root,
            cap_mask: CapMask::for_kind(ProcessKind::Root),
            permission_mode: self.permission_mode,
            isolation_mode: IsolationMode::Worktree,
            scope: PathScope::new(root, vec![])
                .map_err(|_| ArtifactError::Conflict("Workspace scope unavailable".into()))?,
        };
        let gate =
            PolicyGate::new(ctx).map_err(|_| ArtifactError::Invalid("Invalid context".into()))?;
        let needs = if inspect {
            !static_read_only(cmd)
        } else {
            self.permission_mode.requires_isolated_worktree()
        };
        Ok(match gate.evaluate_command(cmd, root) {
            GateDecision::Allow if needs => Simulation::result(
                "NEEDS_CONTEXT",
                true,
                "Runtime isolation and path checks required",
            ),
            GateDecision::Allow => Simulation::result("SAFE", false, "Static policy only"),
            GateDecision::RequiresApproval { .. } => {
                Simulation::result("REQUIRES_APPROVAL", needs, "Approval required by policy")
            }
            GateDecision::Blocked { .. } => {
                Simulation::result("BLOCKED", needs, "Denied by policy")
            }
        })
    }
}
