use super::slug::{validate_effort, validate_model_slug};
use crate::artifacts::Result;
use lockbay_core::PermissionMode;

pub(crate) fn default_model() -> &'static str {
    "gpt-5.3-codex"
}

/// Verified against codex-cli 0.178.0 `codex exec --help` sandbox flags.
pub(crate) fn min_version() -> (u16, u16) {
    (0, 178)
}

pub(crate) fn args(
    model: Option<&str>,
    effort: Option<&str>,
    permission: PermissionMode,
) -> Result<Vec<String>> {
    let mut args = vec!["exec".to_owned(), "--json".to_owned()];
    if let Some(model) = model {
        args.push("--model".to_owned());
        args.push(validate_model_slug(model)?);
    }
    if let Some(effort) = effort {
        args.push("-c".to_owned());
        args.push(format!(
            "model_reasoning_effort={}",
            validate_effort(effort)?
        ));
    }
    match permission {
        // No provider approval channel is wired: fail-closed to the CLI read-only sandbox.
        PermissionMode::Ask => args.extend(["-s".to_owned(), "read-only".to_owned()]),
        PermissionMode::Auto => args.extend(["-s".to_owned(), "workspace-write".to_owned()]),
        PermissionMode::FullAccess => {
            args.push("--dangerously-bypass-approvals-and-sandbox".to_owned());
        }
        PermissionMode::AcceptEdits => {
            // Rejected by the capability gate; keep a non-escalating fallback.
            args.extend(["-s".to_owned(), "read-only".to_owned()]);
        }
    }
    Ok(args)
}
