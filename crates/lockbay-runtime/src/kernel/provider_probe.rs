use super::provider::{
    CapabilityDecision, CapabilityQuery, LaunchKind as L, OsFamily, evaluate_capability,
    probe_version,
};
use crate::discovery::cli_presets;
use lockbay_core::{IsolationMode as I, PermissionMode as P, ProcessKind as K};
use schemars::JsonSchema;
use serde::Serialize;
use std::{
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

pub const PROBE_SCHEMA_VERSION: u32 = 1;
pub const PROVIDER_PROBE_TTL: Duration = Duration::from_secs(60);

const PROVIDERS: [&str; 3] = ["claude", "codex", "gemini"];
const SCENARIO_SPECS: [(&str, K, I, P, L); 8] = [
    ("launch", K::Root, I::Worktree, P::Auto, L::Launch),
    ("resume", K::Root, I::Worktree, P::Auto, L::Resume),
    ("root_ask", K::Root, I::SharedReadWrite, P::Ask, L::Launch),
    (
        "root_accept_edits",
        K::Root,
        I::Worktree,
        P::AcceptEdits,
        L::Launch,
    ),
    (
        "root_full_access",
        K::Root,
        I::Worktree,
        P::FullAccess,
        L::Launch,
    ),
    ("worker", K::Worker, I::Worktree, P::Auto, L::Launch),
    ("probe", K::Probe, I::SharedReadOnly, P::Auto, L::Launch),
    (
        "reviewer",
        K::Reviewer,
        I::SharedReadOnly,
        P::Auto,
        L::Launch,
    ),
];

/// Closed, redacted response schema. String fields only ever hold the fixed codes below.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
pub struct CapabilityCell {
    pub scenario: &'static str,
    pub supported: bool,
    pub reason: Option<&'static str>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
pub struct ProviderDiagnosticView {
    /// Fixed provider id: `claude` | `codex` | `gemini`.
    pub provider: &'static str,
    pub available: bool,
    /// Sanitized version token only; never raw CLI output.
    pub version: Option<String>,
    /// Fixed modes: `launch` | `resume`.
    pub supported_modes: Vec<&'static str>,
    pub capabilities: Vec<CapabilityCell>,
    /// Fixed errors: `not_installed` | `probe_failed` | `version_unverified`.
    pub error: Option<&'static str>,
    pub unsupported_reasons: Vec<&'static str>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, JsonSchema)]
pub struct ProviderDiagnostics {
    pub schema_version: u32,
    pub providers: Vec<ProviderDiagnosticView>,
}

fn reason_from_code(code: &str) -> &'static str {
    match code {
        "read_only_provider_unverified" => "read_only_provider_unverified",
        "provider_cli_unverified" => "provider_cli_unverified",
        "permission_mode_unverified" => "permission_mode_unverified",
        "unsupported_provider_version" => "unsupported_provider_version",
        "provider_version_unverified" => "provider_version_unverified",
        "resume_requires_verified_version" => "resume_requires_verified_version",
        _ => "unsupported_combination",
    }
}

fn capability_cells(provider: &str, version: Option<&str>) -> Vec<CapabilityCell> {
    SCENARIO_SPECS
        .into_iter()
        .map(|(scenario, role, isolation, permission, launch)| {
            let query = CapabilityQuery {
                provider,
                version,
                os: OsFamily::host(),
                launch,
                role,
                isolation,
                permission,
                custom_script: false,
                trusted_custom_script: false,
                has_reference_dirs: false,
            };
            match evaluate_capability(query) {
                CapabilityDecision::Supported(_) => CapabilityCell {
                    scenario,
                    supported: true,
                    reason: None,
                },
                CapabilityDecision::Unsupported { code, .. } => CapabilityCell {
                    scenario,
                    supported: false,
                    reason: Some(reason_from_code(code)),
                },
            }
        })
        .collect()
}

fn collect_reasons(cells: &[CapabilityCell]) -> Vec<&'static str> {
    let mut reasons = Vec::new();
    for reason in cells.iter().filter_map(|cell| cell.reason) {
        if !reasons.contains(&reason) {
            reasons.push(reason);
        }
    }
    reasons
}

fn supported_modes(cells: &[CapabilityCell]) -> Vec<&'static str> {
    cells
        .iter()
        .filter(|cell| cell.supported && matches!(cell.scenario, "launch" | "resume"))
        .map(|cell| cell.scenario)
        .collect()
}

fn sanitize_version(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
        && trimmed.bytes().any(|b| b.is_ascii_digit())
        && trimmed.contains('.');
    valid.then(|| trimmed.to_owned())
}

fn build_view(
    provider: &'static str,
    available: bool,
    raw_version: Option<&str>,
) -> ProviderDiagnosticView {
    let sanitized = if available {
        raw_version.and_then(sanitize_version)
    } else {
        None
    };
    let error = if !available {
        Some("not_installed")
    } else if sanitized.is_none() {
        Some(match raw_version {
            Some(_) => "version_unverified",
            None => "probe_failed",
        })
    } else {
        None
    };
    let capabilities = capability_cells(provider, sanitized.as_deref());
    let modes = supported_modes(&capabilities);
    let unsupported_reasons = collect_reasons(&capabilities);
    ProviderDiagnosticView {
        provider,
        available,
        version: sanitized,
        supported_modes: modes,
        capabilities,
        error,
        unsupported_reasons,
    }
}

fn collect_diagnostics(
    available: impl Fn(&str) -> bool,
    probe: impl Fn(&str) -> Option<String>,
) -> ProviderDiagnostics {
    let mut providers = Vec::with_capacity(PROVIDERS.len());
    for provider in PROVIDERS {
        let is_available = available(provider);
        let raw_version = if is_available { probe(provider) } else { None };
        providers.push(build_view(provider, is_available, raw_version.as_deref()));
    }
    ProviderDiagnostics {
        schema_version: PROBE_SCHEMA_VERSION,
        providers,
    }
}

struct CachedSnapshot {
    created_at: Instant,
    snapshot: ProviderDiagnostics,
}

static CACHE: LazyLock<Mutex<Option<CachedSnapshot>>> = LazyLock::new(|| Mutex::new(None));

fn fetch_with_cache<F>(
    cache: &Mutex<Option<CachedSnapshot>>,
    now: Instant,
    ttl: Duration,
    probe: F,
) -> ProviderDiagnostics
where
    F: FnOnce() -> ProviderDiagnostics,
{
    if let Ok(guard) = cache.lock()
        && let Some(entry) = guard.as_ref()
        && now.saturating_duration_since(entry.created_at) < ttl
    {
        return entry.snapshot.clone();
    }
    let snapshot = probe();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(CachedSnapshot {
            created_at: now,
            snapshot: snapshot.clone(),
        });
    }
    snapshot
}

fn probe_live() -> ProviderDiagnostics {
    let presets = cli_presets();
    let available = |preset_id: &str| {
        presets.iter().any(|preset| {
            preset.preset_id == preset_id && preset.available && preset.resolved_path.is_some()
        })
    };
    // probe_version validates the resolved path and runs a bounded 3s version probe.
    collect_diagnostics(available, |preset_id| probe_version(preset_id, false))
}

/// On-demand provider diagnostics guarded by a fixed TTL cache. Never called from the
/// 15s `/api/diagnostics` poll; only `GET /api/diagnostics/providers` triggers probing.
pub fn provider_diagnostics() -> ProviderDiagnostics {
    fetch_with_cache(&CACHE, Instant::now(), PROVIDER_PROBE_TTL, probe_live)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn view(provider: &'static str, available: bool, raw: Option<&str>) -> ProviderDiagnosticView {
        build_view(provider, available, raw)
    }

    #[test]
    fn version_tokens_are_strictly_sanitized() {
        for good in ["2.1.348", "0.178.363", "1.0.25-nightly", " 2.1.0 "] {
            assert!(sanitize_version(good).is_some(), "{good:?}");
        }
        let long = format!("1.{}", "0".repeat(70));
        for bad in [
            "",
            "abcdef",
            "2.1.0\nx",
            "\u{1b}[31m2.1.0",
            "2.1.0;id",
            "2.1.0 2.1.0",
            "模型2.1",
            long.as_str(),
        ] {
            assert!(sanitize_version(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn failure_states_map_to_fixed_errors_and_unsupported_reasons() {
        let missing = view("claude", false, None);
        assert!(!missing.available);
        assert_eq!(missing.error, Some("not_installed"));
        assert!(missing.version.is_none());
        assert!(missing.supported_modes.is_empty());
        assert!(
            missing
                .unsupported_reasons
                .contains(&"provider_version_unverified")
        );

        let failed = view("codex", true, None);
        assert_eq!(failed.error, Some("probe_failed"));
        assert!(
            failed
                .unsupported_reasons
                .contains(&"resume_requires_verified_version")
        );

        let hostile = view("codex", true, Some("SECRET-TOKEN;rm"));
        assert_eq!(hostile.error, Some("version_unverified"));
        assert!(hostile.version.is_none());
        let encoded = serde_json::to_string(&hostile).unwrap_or_default();
        assert!(!encoded.contains("SECRET"), "{encoded}");
    }

    #[test]
    fn capability_summary_is_fail_closed_per_provider() {
        let claude = view("claude", true, Some("2.1.348"));
        assert_eq!(claude.version.as_deref(), Some("2.1.348"));
        assert_eq!(claude.error, None);
        assert_eq!(claude.supported_modes, vec!["launch", "resume"]);
        assert_eq!(claude.capabilities.len(), 8);
        let probe_cell = claude
            .capabilities
            .iter()
            .find(|cell| cell.scenario == "probe")
            .and_then(|cell| cell.reason);
        assert_eq!(probe_cell, Some("read_only_provider_unverified"));

        let gemini = view("gemini", true, Some("0.1.0"));
        assert!(gemini.supported_modes.is_empty());
        assert!(
            gemini
                .unsupported_reasons
                .contains(&"provider_cli_unverified")
        );

        let old_claude = view("claude", true, Some("0.9.0"));
        assert!(
            old_claude
                .unsupported_reasons
                .contains(&"unsupported_provider_version")
        );
    }

    #[test]
    fn serialization_uses_fixed_redacted_field_and_enum_names() {
        let diag = ProviderDiagnostics {
            schema_version: PROBE_SCHEMA_VERSION,
            providers: vec![view("claude", true, Some("2.1.348"))],
        };
        let value = serde_json::to_value(&diag).unwrap_or_default();
        assert_eq!(value["schema_version"], 1);
        let provider = &value["providers"][0];
        assert_eq!(provider["provider"], "claude");
        assert_eq!(provider["error"], serde_json::Value::Null);
        assert_eq!(provider["supported_modes"][0], "launch");
        assert_eq!(provider["supported_modes"][1], "resume");
        let cell = &provider["capabilities"][0];
        assert_eq!(cell["scenario"], "launch");
        assert_eq!(cell["supported"], true);
        assert!(cell["reason"].is_null());
    }

    #[test]
    fn probes_are_skipped_for_unavailable_providers_and_ttl_cache_reuses_results() {
        let calls = RefCell::new(Vec::new());
        let diag = collect_diagnostics(
            |preset| preset == "claude",
            |preset| {
                calls.borrow_mut().push(preset.to_owned());
                Some("2.1.348".to_owned())
            },
        );
        assert_eq!(*calls.borrow(), vec!["claude".to_owned()]);
        assert_eq!(diag.schema_version, PROBE_SCHEMA_VERSION);
        assert_eq!(diag.providers.len(), 3);

        let cache: Mutex<Option<CachedSnapshot>> = Mutex::new(None);
        let base = Instant::now();
        let mut probes = 0_u32;
        let stamp = |tag: u32| ProviderDiagnostics {
            schema_version: tag,
            providers: Vec::new(),
        };
        let first = fetch_with_cache(&cache, base, PROVIDER_PROBE_TTL, || {
            probes += 1;
            stamp(1)
        });
        assert_eq!(first.schema_version, 1);
        let reused = fetch_with_cache(
            &cache,
            base + Duration::from_secs(59),
            PROVIDER_PROBE_TTL,
            || {
                probes += 1;
                stamp(2)
            },
        );
        assert_eq!(reused.schema_version, 1);
        assert_eq!(probes, 1);
        let expired = fetch_with_cache(
            &cache,
            base + PROVIDER_PROBE_TTL,
            PROVIDER_PROBE_TTL,
            || {
                probes += 1;
                stamp(3)
            },
        );
        assert_eq!(expired.schema_version, 3);
        assert_eq!(probes, 2);
    }
}
