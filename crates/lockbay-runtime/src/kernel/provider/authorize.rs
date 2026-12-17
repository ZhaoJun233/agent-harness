use super::{
    capability::{CapabilityDecision, CapabilityQuery, LaunchKind, OsFamily, evaluate_capability},
    launch::{derived_custom_script_trusted, probe_version},
};
use crate::artifacts::{ArtifactError as E, Result};
use lockbay_core::{IsolationMode, PermissionMode, ProcessKind};
use lockbay_store::{GoalRecord, ProcessRecord};

pub(crate) struct RootPolicy<'a> {
    pub provider: &'a str,
    pub role: ProcessKind,
    pub isolation: IsolationMode,
    pub permission: PermissionMode,
    pub custom_script: bool,
    pub trusted_custom_script: bool,
    pub has_reference_dirs: bool,
}

fn decision_query<'a>(policy: &'a RootPolicy<'a>, version: Option<&'a str>) -> CapabilityQuery<'a> {
    CapabilityQuery {
        provider: policy.provider,
        version,
        os: OsFamily::host(),
        launch: LaunchKind::Launch,
        role: policy.role,
        isolation: policy.isolation,
        permission: policy.permission,
        custom_script: policy.custom_script,
        trusted_custom_script: policy.trusted_custom_script,
        has_reference_dirs: policy.has_reference_dirs,
    }
}

pub(crate) fn authorize_root<'a>(policy: &'a RootPolicy<'a>) -> Result<()> {
    let version = probe_version(policy.provider, policy.custom_script);
    match evaluate_capability(decision_query(policy, version.as_deref())) {
        CapabilityDecision::Supported(capability) => {
            let _ = capability.os;
            Ok(())
        }
        CapabilityDecision::Unsupported { code, reason } => Err(E::Invalid(format!(
            "unsupported capability combination [{code}]: {reason}"
        ))),
    }
}

pub(crate) fn authorize_spawn(
    kind: ProcessKind,
    preset_id: Option<&str>,
    custom_cmd: Option<&str>,
    parent: &ProcessRecord,
    goal: &GoalRecord,
) -> Result<String> {
    let resolved_preset = preset_id
        .map(str::to_owned)
        .unwrap_or_else(|| parent.preset_id.clone());
    let isolation = if kind == ProcessKind::Worker {
        IsolationMode::Worktree
    } else {
        IsolationMode::SharedReadOnly
    };
    let custom_cmd = custom_cmd.filter(|cmd| !cmd.trim().is_empty());
    let custom_script = custom_cmd.is_some();
    // Derivation trust is never inherited from Root: only an explicit trusted entry allow-list.
    let trusted_custom_script = custom_script && derived_custom_script_trusted(custom_cmd);
    let version = probe_version(&resolved_preset, custom_script);
    let query = CapabilityQuery {
        provider: &resolved_preset,
        version: version.as_deref(),
        os: OsFamily::host(),
        launch: LaunchKind::Launch,
        role: kind,
        isolation,
        permission: goal.permission_mode,
        custom_script,
        trusted_custom_script,
        has_reference_dirs: !goal.reference_dirs.is_empty(),
    };
    match evaluate_capability(query) {
        CapabilityDecision::Supported(capability) => {
            let _ = capability.os;
            Ok(resolved_preset)
        }
        CapabilityDecision::Unsupported { code, reason } => Err(E::Forbidden(format!(
            "derived capability unsupported [{code}]: {reason}"
        ))),
    }
}
