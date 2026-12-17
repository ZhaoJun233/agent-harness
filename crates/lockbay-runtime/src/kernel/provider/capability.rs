use super::spec::{Capability, Provider, min_version, parse_version, unsupported};
pub(crate) use super::spec::{CapabilityDecision, CapabilityQuery, LaunchKind, OsFamily};
use lockbay_core::{IsolationMode, PermissionMode, ProcessKind};

fn check_role_boundary(query: &CapabilityQuery<'_>) -> Option<CapabilityDecision> {
    if query.role.is_read_only() && query.isolation != IsolationMode::SharedReadOnly {
        return Some(unsupported(
            "read_only_isolation_mismatch",
            format!(
                "read-only role {} requires shared_read_only isolation",
                query.role
            ),
        ));
    }
    if !query.role.is_read_only() && query.isolation == IsolationMode::SharedReadOnly {
        return Some(unsupported(
            "writable_role_read_only_isolation",
            format!(
                "writable role {} cannot run under shared_read_only isolation",
                query.role
            ),
        ));
    }
    if query.role.is_read_only() && query.permission == PermissionMode::FullAccess {
        return Some(unsupported(
            "read_only_role_full_access",
            format!(
                "read-only role {} cannot inherit full_access permission",
                query.role
            ),
        ));
    }
    // 下限：policy.rs 规定 full_access 必须处于隔离 worktree。
    if !query.permission.allows_isolation(query.isolation) {
        return Some(unsupported(
            "permission_isolation_mismatch",
            "full_access requires isolated worktree".to_owned(),
        ));
    }
    None
}

/// Provider CLI launch requires explicit verified per-mode flags; unverified combinations
/// fail closed instead of assuming the CLI enforces a requested permission or read-only boundary.
fn check_provider_cli_boundary(
    provider: Provider,
    query: &CapabilityQuery<'_>,
) -> Option<CapabilityDecision> {
    if provider == Provider::Shell && query.has_reference_dirs {
        return Some(unsupported(
            "shell_reference_dir_unbounded",
            "interactive shell cannot guarantee read-only reference directories".to_owned(),
        ));
    }
    if provider == Provider::Shell
        && !matches!(
            query.permission,
            PermissionMode::Auto | PermissionMode::FullAccess
        )
    {
        return Some(unsupported(
            "shell_permission_unverified",
            "interactive shell requires auto or full_access; ask/accept_edits has no approval channel"
                .to_owned(),
        ));
    }
    if query.custom_script {
        return None;
    }
    if !matches!(
        provider,
        Provider::Claude | Provider::Codex | Provider::Gemini
    ) {
        return None;
    }
    if query.role.is_read_only() {
        return Some(unsupported(
            "read_only_provider_unverified",
            format!(
                "read-only role {} cannot run provider CLI {} without a verified read-only sandbox; use a trusted custom script",
                query.role,
                provider.as_str()
            ),
        ));
    }
    if provider == Provider::Gemini {
        return Some(unsupported(
            "provider_cli_unverified",
            "gemini permission-mode flags are not verified on this host".to_owned(),
        ));
    }
    if provider == Provider::Codex && query.permission == PermissionMode::AcceptEdits {
        return Some(unsupported(
            "permission_mode_unverified",
            "codex has no verified accept_edits mapping; use ask, auto, or full_access".to_owned(),
        ));
    }
    None
}

pub(crate) fn evaluate_capability(query: CapabilityQuery<'_>) -> CapabilityDecision {
    let Some(provider) = Provider::parse(query.provider) else {
        return unsupported(
            "unsupported_provider",
            format!("unsupported provider preset '{}'", query.provider),
        );
    };
    if let Some(denial) = check_role_boundary(&query) {
        return denial;
    }
    if provider == Provider::Shell && query.role != ProcessKind::Root {
        return unsupported(
            "shell_preset_restricted_to_root",
            format!(
                "shell preset is not allowed for derived role {}",
                query.role
            ),
        );
    }
    if provider == Provider::Custom && !query.custom_script {
        return unsupported(
            "missing_custom_script",
            "custom preset requires a custom_cmd".to_owned(),
        );
    }
    if query.has_reference_dirs && query.role != ProcessKind::Root && query.custom_script {
        return unsupported(
            "reference_dir_unbounded",
            format!(
                "derived role {} cannot run a custom script while read-only reference directories are attached",
                query.role
            ),
        );
    }
    if query.custom_script && query.role != ProcessKind::Root && !query.trusted_custom_script {
        return unsupported(
            "untrusted_custom_script",
            format!(
                "derived role {} cannot run custom_cmd without an explicit trusted script allow-list",
                query.role
            ),
        );
    }
    if let Some(denial) = check_provider_cli_boundary(provider, &query) {
        return denial;
    }
    let version = match parse_version(query.version) {
        Ok(version) => version,
        Err(reason) => return unsupported("invalid_provider_version", reason),
    };
    let native_cli = matches!(
        provider,
        Provider::Claude | Provider::Codex | Provider::Gemini
    ) && !query.custom_script;
    match (min_version(provider), version) {
        (Some(min), super::spec::VersionClass::Known { major, minor }) if native_cli => {
            if (major, minor) < min {
                return unsupported(
                    "unsupported_provider_version",
                    format!(
                        "{} version {major}.{minor} is below verified minimum {}.{}",
                        provider.as_str(),
                        min.0,
                        min.1
                    ),
                );
            }
        }
        (Some(_), super::spec::VersionClass::Unknown) if native_cli => {
            if query.launch == LaunchKind::Resume {
                return unsupported(
                    "resume_requires_verified_version",
                    "resume requires a verified provider CLI version".to_owned(),
                );
            }
            return unsupported(
                "provider_version_unverified",
                format!(
                    "{} CLI version could not be verified; launch refused fail-closed",
                    provider.as_str()
                ),
            );
        }
        _ => {}
    }
    if query.launch == LaunchKind::Resume {
        if matches!(provider, Provider::Shell | Provider::Custom) {
            return unsupported(
                "resume_unsupported",
                format!("{} has no verified resume protocol", provider.as_str()),
            );
        }
        if matches!(version, super::spec::VersionClass::Unknown) {
            return unsupported(
                "resume_requires_verified_version",
                "resume requires a verified provider CLI version".to_owned(),
            );
        }
    }
    CapabilityDecision::Supported(Capability {
        provider,
        version,
        os: query.os,
        stdin_only_input: true,
        allow_custom_script: query.custom_script && query.trusted_custom_script,
        allow_resume: query.launch == LaunchKind::Resume
            && version != super::spec::VersionClass::Unknown,
    })
}

#[cfg(test)]
mod tests {
    use super::super::spec::VersionClass;
    use super::*;

    fn query<'a>(provider: &'a str, role: ProcessKind) -> CapabilityQuery<'a> {
        CapabilityQuery {
            provider,
            version: Some("2.1.0"),
            os: OsFamily::host(),
            launch: LaunchKind::Launch,
            role,
            isolation: if role.is_read_only() {
                IsolationMode::SharedReadOnly
            } else {
                IsolationMode::Worktree
            },
            permission: PermissionMode::Auto,
            custom_script: false,
            trusted_custom_script: false,
            has_reference_dirs: false,
        }
    }

    #[test]
    fn fails_closed_on_policy_lower_bound_and_role_escalation() {
        let mut full = query("claude", ProcessKind::Root);
        full.permission = PermissionMode::FullAccess;
        full.isolation = IsolationMode::SharedReadWrite;
        assert!(matches!(
            evaluate_capability(full),
            CapabilityDecision::Unsupported {
                code: "permission_isolation_mismatch",
                ..
            }
        ));

        let mut ro_write = query("claude", ProcessKind::Probe);
        ro_write.isolation = IsolationMode::Worktree;
        assert!(matches!(
            evaluate_capability(ro_write),
            CapabilityDecision::Unsupported {
                code: "read_only_isolation_mismatch",
                ..
            }
        ));

        let mut root_ro = query("claude", ProcessKind::Root);
        root_ro.isolation = IsolationMode::SharedReadOnly;
        assert!(matches!(
            evaluate_capability(root_ro),
            CapabilityDecision::Unsupported {
                code: "writable_role_read_only_isolation",
                ..
            }
        ));

        let mut probe_full = query("claude", ProcessKind::Probe);
        probe_full.permission = PermissionMode::FullAccess;
        assert!(matches!(
            evaluate_capability(probe_full),
            CapabilityDecision::Unsupported {
                code: "read_only_role_full_access",
                ..
            }
        ));
    }

    #[test]
    fn derived_custom_scripts_require_explicit_trust_and_root_shell_is_bounded() {
        let mut probe = query("claude", ProcessKind::Probe);
        probe.custom_script = true;
        assert!(matches!(
            evaluate_capability(probe),
            CapabilityDecision::Unsupported {
                code: "untrusted_custom_script",
                ..
            }
        ));
        let mut trusted = query("claude", ProcessKind::Probe);
        trusted.custom_script = true;
        trusted.trusted_custom_script = true;
        assert!(matches!(
            evaluate_capability(trusted),
            CapabilityDecision::Supported(Capability {
                stdin_only_input: true,
                allow_custom_script: true,
                ..
            })
        ));

        let mut shell_root = query("shell", ProcessKind::Root);
        shell_root.isolation = IsolationMode::SharedReadWrite;
        assert!(matches!(
            evaluate_capability(shell_root),
            CapabilityDecision::Supported(_)
        ));
        let mut shell_ask = query("shell", ProcessKind::Root);
        shell_ask.isolation = IsolationMode::SharedReadWrite;
        shell_ask.permission = PermissionMode::Ask;
        assert!(matches!(
            evaluate_capability(shell_ask),
            CapabilityDecision::Unsupported {
                code: "shell_permission_unverified",
                ..
            }
        ));
        let mut shell_worker = query("shell", ProcessKind::Worker);
        shell_worker.isolation = IsolationMode::SharedReadWrite;
        assert!(matches!(
            evaluate_capability(shell_worker),
            CapabilityDecision::Unsupported {
                code: "shell_preset_restricted_to_root",
                ..
            }
        ));

        let mut custom_root = query("custom", ProcessKind::Root);
        custom_root.isolation = IsolationMode::SharedReadWrite;
        assert!(matches!(
            evaluate_capability(custom_root),
            CapabilityDecision::Unsupported {
                code: "missing_custom_script",
                ..
            }
        ));
        custom_root.custom_script = true;
        custom_root.trusted_custom_script = true;
        assert!(matches!(
            evaluate_capability(custom_root),
            CapabilityDecision::Supported(_)
        ));
    }

    #[test]
    fn provider_cli_read_only_and_unverified_permission_modes_fail_closed() {
        let probe = query("claude", ProcessKind::Probe);
        assert!(matches!(
            evaluate_capability(probe),
            CapabilityDecision::Unsupported {
                code: "read_only_provider_unverified",
                ..
            }
        ));
        let mut gemini = query("gemini", ProcessKind::Root);
        gemini.isolation = IsolationMode::SharedReadWrite;
        assert!(matches!(
            evaluate_capability(gemini),
            CapabilityDecision::Unsupported {
                code: "provider_cli_unverified",
                ..
            }
        ));
        let mut codex_edits = query("codex", ProcessKind::Root);
        codex_edits.isolation = IsolationMode::SharedReadWrite;
        codex_edits.permission = PermissionMode::AcceptEdits;
        assert!(matches!(
            evaluate_capability(codex_edits),
            CapabilityDecision::Unsupported {
                code: "permission_mode_unverified",
                ..
            }
        ));
        let mut claude_ask = query("claude", ProcessKind::Root);
        claude_ask.isolation = IsolationMode::SharedReadWrite;
        claude_ask.permission = PermissionMode::Ask;
        assert!(matches!(
            evaluate_capability(claude_ask),
            CapabilityDecision::Supported(_)
        ));
        let mut codex_auto = query("codex", ProcessKind::Root);
        codex_auto.isolation = IsolationMode::SharedReadWrite;
        assert!(matches!(
            evaluate_capability(codex_auto),
            CapabilityDecision::Supported(_)
        ));
    }

    #[test]
    fn validates_versions_and_resume_and_unknown_providers() {
        let mut bad = query("nope", ProcessKind::Root);
        assert!(matches!(
            evaluate_capability(bad),
            CapabilityDecision::Unsupported {
                code: "unsupported_provider",
                ..
            }
        ));
        bad.provider = "claude";
        bad.version = Some("0.9.0");
        assert!(matches!(
            evaluate_capability(bad),
            CapabilityDecision::Unsupported {
                code: "unsupported_provider_version",
                ..
            }
        ));
        bad.version = Some("garbage");
        assert!(matches!(
            evaluate_capability(bad),
            CapabilityDecision::Unsupported {
                code: "invalid_provider_version",
                ..
            }
        ));
        let mut unknown = query("codex", ProcessKind::Root);
        unknown.version = None;
        assert!(matches!(
            evaluate_capability(unknown),
            CapabilityDecision::Unsupported {
                code: "provider_version_unverified",
                ..
            }
        ));
        let mut custom_unknown = query("custom", ProcessKind::Root);
        custom_unknown.version = None;
        custom_unknown.custom_script = true;
        custom_unknown.trusted_custom_script = true;
        assert!(matches!(
            evaluate_capability(custom_unknown),
            CapabilityDecision::Supported(_)
        ));
        let mut resume = query("claude", ProcessKind::Root);
        resume.launch = LaunchKind::Resume;
        resume.version = None;
        assert!(matches!(
            evaluate_capability(resume),
            CapabilityDecision::Unsupported {
                code: "resume_requires_verified_version",
                ..
            }
        ));
        resume.version = Some("2.1.0");
        assert!(matches!(
            evaluate_capability(resume),
            CapabilityDecision::Supported(Capability {
                allow_resume: true,
                version: VersionClass::Known { major: 2, minor: 1 },
                ..
            })
        ));
    }
}
