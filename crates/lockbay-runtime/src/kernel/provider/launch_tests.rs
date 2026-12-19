#![allow(clippy::expect_used)]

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
    .expect("claude provider args");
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
        .expect("claude bypass args");
    assert!(
        bypass
            .windows(2)
            .any(|w| w == ["--permission-mode", "bypassPermissions"])
    );
    assert!(!bypass.iter().any(|a| a == "--permission-prompts"));

    let codex =
        provider_args("codex", None, Some("xhigh"), PermissionMode::Auto).expect("codex args");
    assert_eq!(
        codex,
        vec![
            "exec",
            "--json",
            "--model",
            "gpt-5.3-codex",
            "-c",
            "model_reasoning_effort=xhigh",
            "-c",
            "sandbox_mode=workspace-write"
        ]
    );
    let codex_ask =
        provider_args("codex", None, None, PermissionMode::Ask).expect("codex ask args");
    assert!(
        codex_ask
            .windows(2)
            .any(|w| w == ["-c", "sandbox_mode=read-only"])
    );

    let gemini =
        provider_args("gemini", None, Some("medium"), PermissionMode::Auto).expect("gemini args");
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
fn codex_args_stay_resume_safe_without_exec_only_sandbox_flag() {
    for permission in [
        PermissionMode::Ask,
        PermissionMode::AcceptEdits,
        PermissionMode::Auto,
        PermissionMode::FullAccess,
    ] {
        let args = provider_args("codex", None, None, permission).expect("codex args");
        assert!(
            !args.iter().any(|a| a == "-s" || a == "--sandbox"),
            "codex exec resume rejects -s; args must stay resume-safe: {args:?}"
        );
    }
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

#[test]
fn codex_resume_args_splice_exact_exec_resume_sequence() {
    let args = provider_args("codex", None, Some("high"), PermissionMode::Auto)
        .expect("codex provider args");
    let resumed = with_resume_args("codex", args.clone(), Some("sess-123"));
    if !resume_supported("codex") {
        assert_eq!(resumed, args, "unsupported host must not splice resume");
        return;
    }
    assert_eq!(
        resumed,
        vec![
            "exec",
            "resume",
            "sess-123",
            "--json",
            "--model",
            "gpt-5.3-codex",
            "-c",
            "model_reasoning_effort=high",
            "-c",
            "sandbox_mode=workspace-write"
        ]
    );
}
