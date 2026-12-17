use super::slug::validate_model_slug;
use crate::artifacts::Result;
use lockbay_core::PermissionMode;

pub(crate) fn default_model() -> &'static str {
    "gemini-2.5-pro"
}

pub(crate) fn min_version() -> (u16, u16) {
    (0, 1)
}

/// Gemini permission-mode flags are not verified yet; capability gate fail-closes launches.
pub(crate) fn args(
    model: Option<&str>,
    effort: Option<&str>,
    _permission: PermissionMode,
) -> Result<Vec<String>> {
    let mut args = vec!["--output-format".to_owned(), "stream-json".to_owned()];
    if let Some(model) = model {
        args.push("--model".to_owned());
        args.push(validate_model_slug(model)?);
    }
    if let Some(effort) = effort {
        args.push("--reasoning-effort".to_owned());
        args.push(slug_effort(effort)?);
    }
    Ok(args)
}

fn slug_effort(raw: &str) -> Result<String> {
    super::slug::validate_effort(raw)
}
