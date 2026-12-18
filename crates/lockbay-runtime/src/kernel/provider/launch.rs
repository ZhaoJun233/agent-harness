use super::{
    CapabilityDecision, CapabilityQuery, LaunchKind, OsFamily, claude, codex, evaluate_capability,
    gemini,
    slug::{ALLOWED_EFFORTS, validate_effort, validate_model_slug},
    trust, version, win_cmd,
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    discovery::{cli_presets, find_executable},
    kernel::model::{default_preset_model, split_command},
};
use lockbay_core::{IsolationMode, PermissionMode, ProcessKind};
use std::path::{Path, PathBuf};

pub(crate) struct LaunchRequest<'a> {
    pub repo_root: &'a Path,
    pub preset_id: &'a str,
    pub model_name: Option<&'a str>,
    pub reasoning_effort: Option<&'a str>,
    pub custom_cmd: Option<&'a str>,
    pub permission: PermissionMode,
}

impl<'a> LaunchRequest<'a> {
    /// 按 Provider 能力矩阵决定是否以 `LaunchKind::Resume` 续接原生会话；能力不支持时回退全新启动。
    pub(crate) fn resolve_with_resume(
        self,
        session_id: Option<&str>,
    ) -> Result<win_cmd::LaunchSpec> {
        resolve_command(self, session_id)
    }
}

pub(crate) fn default_cli_model(preset_id: &str) -> Option<&'static str> {
    match preset_id {
        "claude" => Some(claude::default_model()),
        "codex" => Some(codex::default_model()),
        "gemini" => Some(gemini::default_model()),
        _ => None,
    }
}

pub(crate) fn supported_efforts(preset_id: &str) -> Vec<String> {
    match preset_id {
        "claude" | "codex" | "gemini" => ALLOWED_EFFORTS.iter().map(|s| (*s).to_owned()).collect(),
        _ => Vec::new(),
    }
}

pub(crate) fn normalized_effort(raw: &str) -> Result<String> {
    validate_effort(raw)
}

pub(crate) fn validate_model_name(preset_id: &str, raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.len() > 128 {
        return Err(E::Invalid(
            "model_name must be a non-empty model slug up to 128 bytes".into(),
        ));
    }
    let default_display = default_preset_model(preset_id).0;
    if default_display
        .as_deref()
        .is_some_and(|display| display.eq_ignore_ascii_case(trimmed))
    {
        return Ok(trimmed.to_owned());
    }
    validate_model_slug(trimmed)
}

fn resolve_model_arg(preset_id: &str, model_name: Option<&str>) -> Result<Option<String>> {
    let default_display = default_preset_model(preset_id).0;
    let trimmed = model_name.map(str::trim).filter(|s| !s.is_empty());
    match trimmed {
        None => Ok(default_cli_model(preset_id).map(str::to_owned)),
        Some(raw)
            if default_display
                .as_deref()
                .is_some_and(|display| display.eq_ignore_ascii_case(raw)) =>
        {
            Ok(default_cli_model(preset_id).map(str::to_owned))
        }
        Some(raw) => validate_model_slug(raw).map(Some),
    }
}

fn provider_args(
    preset_id: &str,
    model_name: Option<&str>,
    reasoning_effort: Option<&str>,
    permission: PermissionMode,
) -> Result<Vec<String>> {
    match preset_id {
        "claude" | "codex" | "gemini" => {
            let model = resolve_model_arg(preset_id, model_name)?;
            match preset_id {
                "claude" => claude::args(model.as_deref(), reasoning_effort, permission),
                "codex" => codex::args(model.as_deref(), reasoning_effort, permission),
                _ => gemini::args(model.as_deref(), reasoning_effort, permission),
            }
        }
        "shell" | "custom" => Ok(Vec::new()),
        other => Err(E::Invalid(format!("Unsupported preset_id '{other}'"))),
    }
}

fn resolve_custom_exe(repo_root: &Path, first: &str) -> Result<PathBuf> {
    let candidate = Path::new(first);
    let found = if candidate.is_absolute() || candidate.components().count() > 1 {
        let joined = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            repo_root.join(candidate)
        };
        if let Some(raw) = joined.to_str() {
            win_cmd::reject_nonlocal_path_str(raw)?;
        }
        joined.is_file().then_some(joined)
    } else {
        find_executable(first)
    };
    found.ok_or_else(|| E::Invalid(format!("Executable not found: {first}")))
}

/// Resolve provider/custom launch argv. Prompts and review JSON never enter argv; they use stdin.
pub(crate) fn resolve_launch_command(req: LaunchRequest<'_>) -> Result<win_cmd::LaunchSpec> {
    resolve_command(req, None)
}

fn resume_supported(preset_id: &str) -> bool {
    let version = probe_version(preset_id, false);
    let query = CapabilityQuery {
        provider: preset_id,
        version: version.as_deref(),
        os: OsFamily::host(),
        launch: LaunchKind::Resume,
        role: ProcessKind::Root,
        isolation: IsolationMode::Worktree,
        permission: PermissionMode::Auto,
        custom_script: false,
        trusted_custom_script: false,
        has_reference_dirs: false,
    };
    matches!(
        evaluate_capability(query),
        CapabilityDecision::Supported(capability) if capability.allow_resume
    )
}

fn safe_session_id(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    (!trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('-')
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
    .then_some(trimmed)
}

fn with_resume_args(
    preset_id: &str,
    mut args: Vec<String>,
    session_id: Option<&str>,
) -> Vec<String> {
    let Some(session) = session_id.and_then(safe_session_id) else {
        return args;
    };
    if !matches!(preset_id, "claude" | "codex" | "gemini") || !resume_supported(preset_id) {
        return args;
    }
    match preset_id {
        "claude" | "gemini" => {
            args.push("--resume".to_owned());
            args.push(session.to_owned());
        }
        _ => {
            if args.first().map(String::as_str) == Some("exec") {
                args.splice(1..1, ["resume".to_owned(), session.to_owned()]);
            } else {
                args.push("resume".to_owned());
                args.push(session.to_owned());
            }
        }
    }
    args
}

fn resolve_command(
    req: LaunchRequest<'_>,
    session_id: Option<&str>,
) -> Result<win_cmd::LaunchSpec> {
    if let Some(raw) = req.custom_cmd.filter(|s| !s.trim().is_empty()) {
        let words = split_command(raw)?;
        let (first, rest) = words
            .split_first()
            .ok_or_else(|| E::Invalid("custom_cmd is empty".into()))?;
        let exe = resolve_custom_exe(req.repo_root, first)?;
        let exe = win_cmd::resolve_provider_executable(&exe)?;
        return win_cmd::prepare_command(&exe, rest);
    }
    let resolved = cli_presets()
        .into_iter()
        .find(|p| p.preset_id == req.preset_id)
        .and_then(|p| p.resolved_path)
        .ok_or_else(|| E::Invalid(format!("CLI preset '{}' is not installed", req.preset_id)))?;
    let exe = win_cmd::resolve_provider_executable(Path::new(&resolved))?;
    let args = provider_args(
        req.preset_id,
        req.model_name,
        req.reasoning_effort,
        req.permission,
    )?;
    let args = with_resume_args(req.preset_id, args, session_id);
    win_cmd::prepare_command(&exe, &args)
}

pub(crate) fn probe_version(preset_id: &str, custom_script: bool) -> Option<String> {
    if custom_script {
        None
    } else {
        version::probe_provider_version(preset_id)
    }
}

pub(crate) fn derived_custom_script_trusted(custom_cmd: Option<&str>) -> bool {
    custom_cmd.is_some_and(trust::is_trusted_derived_custom_script)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_names_map_to_real_slugs_and_reject_unsafe_model_values() {
        assert_eq!(
            resolve_model_arg("claude", Some("Claude Opus 4.6"))
                .ok()
                .flatten()
                .as_deref(),
            Some("claude-opus-4-6")
        );
        assert_eq!(
            resolve_model_arg("codex", None).ok().flatten().as_deref(),
            Some("gpt-5.3-codex")
        );
        assert_eq!(
            resolve_model_arg("gemini", Some("gemini-2.5-pro"))
                .ok()
                .flatten()
                .as_deref(),
            Some("gemini-2.5-pro")
        );
        assert!(resolve_model_arg("claude", Some("-rf")).is_err());
        assert!(resolve_model_arg("claude", Some("a b")).is_err());
        assert!(validate_model_name("claude", &format!("{}!", "a".repeat(128))).is_err());
    }

    #[test]
    fn provider_args_include_effort_and_permission_mode_flags() {
        let claude = provider_args(
            "claude",
            Some("Claude Opus 4.6"),
            Some("high"),
            PermissionMode::Ask,
        )
        .unwrap_or_else(|_| vec![]);
        assert_eq!(
            claude,
            vec![
                "--print",
                "--output-format",
                "stream-json",
                "--verbose",
                "--model",
                "claude-opus-4-6",
                "--effort",
                "high",
                "--permission-mode",
                "manual",
                "--permission-prompts",
                "none"
            ]
        );
        let bypass = provider_args("claude", None, None, PermissionMode::FullAccess)
            .unwrap_or_else(|_| vec![]);
        assert!(
            bypass
                .windows(2)
                .any(|w| w == ["--permission-mode", "bypassPermissions"])
        );
        assert!(!bypass.iter().any(|a| a == "--permission-prompts"));

        let codex = provider_args("codex", None, Some("xhigh"), PermissionMode::Auto)
            .unwrap_or_else(|_| vec![]);
        assert_eq!(
            codex,
            vec![
                "exec",
                "--json",
                "--model",
                "gpt-5.3-codex",
                "-c",
                "model_reasoning_effort=xhigh",
                "-s",
                "workspace-write"
            ]
        );
        let codex_ask =
            provider_args("codex", None, None, PermissionMode::Ask).unwrap_or_else(|_| vec![]);
        assert!(codex_ask.windows(2).any(|w| w == ["-s", "read-only"]));

        let gemini = provider_args("gemini", None, Some("medium"), PermissionMode::Auto)
            .unwrap_or_else(|_| vec![]);
        assert_eq!(
            gemini,
            vec![
                "--output-format",
                "stream-json",
                "--model",
                "gemini-2.5-pro",
                "--reasoning-effort",
                "medium"
            ]
        );
        assert!(provider_args("shell", Some("-bad"), None, PermissionMode::Auto).is_ok());
    }

    #[test]
    fn custom_script_launch_never_appends_provider_permission_flags() {
        let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let spec = resolve_launch_command(LaunchRequest {
            repo_root: &base,
            preset_id: "claude",
            model_name: Some("Claude Opus 4.6"),
            reasoning_effort: Some("high"),
            custom_cmd: Some("git --version"),
            permission: PermissionMode::FullAccess,
        });
        let spec = spec.unwrap_or_else(|e| panic!("custom launch failed: {e}"));
        assert!(
            !spec.args.iter().any(|a| a.contains("permission")),
            "custom scripts keep legacy argv: {:?}",
            spec.args
        );
    }
}
