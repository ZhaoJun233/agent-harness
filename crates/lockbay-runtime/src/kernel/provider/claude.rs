use super::slug::{validate_effort, validate_model_slug};
use crate::artifacts::Result;
use lockbay_core::PermissionMode;

pub(crate) fn default_model() -> &'static str {
    "claude-opus-4-6"
}

/// Verified against Claude Code 2.1.348 `--help` permission-mode choices.
pub(crate) fn min_version() -> (u16, u16) {
    (2, 1)
}

pub(crate) fn args(
    model: Option<&str>,
    effort: Option<&str>,
    permission: PermissionMode,
) -> Result<Vec<String>> {
    // --print is part of the verified stream-json / permission-prompts contract.
    let mut args = vec![
        "--print".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--verbose".to_owned(),
    ];
    if let Some(model) = model {
        args.push("--model".to_owned());
        args.push(validate_model_slug(model)?);
    }
    if let Some(effort) = effort {
        args.push("--effort".to_owned());
        args.push(validate_effort(effort)?);
    }
    let (mode, prompts) = match permission {
        PermissionMode::Ask => ("manual", Some("none")),
        PermissionMode::AcceptEdits => ("acceptEdits", Some("none")),
        PermissionMode::Auto => ("auto", Some("none")),
        PermissionMode::FullAccess => ("bypassPermissions", None),
    };
    args.push("--permission-mode".to_owned());
    args.push(mode.to_owned());
    if let Some(prompts) = prompts {
        args.push("--permission-prompts".to_owned());
        args.push(prompts.to_owned());
    }
    Ok(args)
}
