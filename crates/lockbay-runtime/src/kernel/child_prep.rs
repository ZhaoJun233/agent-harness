pub(super) use super::child_setup::{
    ChildLaunchRequest, build_child_env, ensure_skills_index, prepare_child_cwd, resolve_child_spec,
};
use super::{
    handoff::reap_in_db,
    paths::{CanonicalReadOnlyPath, PathScope},
    policy_gate::{GateDecision, PolicyContext, PolicyGate},
    provider::{self, RootPolicy},
    service::KernelInner,
    wire::CreateGoalRequest,
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    worktrees::Worktree,
};
use lockbay_core::{CapMask, IsolationMode, PermissionMode, ProcessId, ProcessKind, ProcessState};
use lockbay_store::Blackboard;
use std::{path::Path, sync::Arc};

pub(super) fn allocate_process_id() -> Result<ProcessId> {
    format!("proc-{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
        .parse()
        .map_err(|_| E::Invalid("failed to allocate process_id".into()))
}

pub(super) fn compose_prompt(prompt: &str, summary_context: Option<&str>) -> String {
    match summary_context.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ctx) => format!("[CONTEXT] {ctx}\n{prompt}"),
        None => prompt.to_owned(),
    }
}

pub(super) fn rollback_child_spawn(
    inner: &Arc<KernelInner>,
    db: &Path,
    ws_id: &str,
    proc_id: &ProcessId,
    wt: Option<&Worktree>,
) {
    inner.tokens.revoke_process(proc_id);
    inner.coord.forget_process(proc_id);
    if let Ok(mut board) = Blackboard::new(db) {
        let _ = reap_in_db(
            inner,
            &mut board,
            ws_id,
            proc_id,
            (ProcessState::Failed, "Child spawn failed".into()),
        );
    }
    if let Some(worktree) = wt {
        let _ = worktree.remove_for_retry();
    }
}

pub(super) fn validate_goal_policy(
    repo_root: &Path,
    req: &CreateGoalRequest,
) -> Result<(PermissionMode, IsolationMode, Vec<String>, PolicyGate)> {
    if !matches!(
        req.preset_id.as_str(),
        "claude" | "codex" | "gemini" | "shell" | "custom"
    ) {
        return Err(E::Invalid(format!(
            "Unsupported preset_id '{}'",
            req.preset_id
        )));
    }
    let permission_mode: PermissionMode = req
        .permission_mode
        .parse()
        .map_err(|err: lockbay_core::InvalidAgentOsValue| E::Invalid(err.to_string()))?;
    let isolation_mode: IsolationMode = req
        .isolation_mode
        .parse()
        .map_err(|err: lockbay_core::InvalidAgentOsValue| E::Invalid(err.to_string()))?;
    if isolation_mode == IsolationMode::Worktree && !repo_root.join(".git").exists() {
        return Err(E::Invalid(
            "worktree isolation requires a Git repository".into(),
        ));
    }
    let mut canon_refs = Vec::with_capacity(req.reference_dirs.len());
    let mut ref_strings = Vec::with_capacity(req.reference_dirs.len());
    for raw in &req.reference_dirs {
        let resolved = CanonicalReadOnlyPath::resolve(Path::new(raw), repo_root)
            .map_err(|err| E::Invalid(err.to_string()))?;
        ref_strings.push(resolved.as_path().display().to_string());
        canon_refs.push(resolved);
    }
    let scope = PathScope::new(repo_root, canon_refs).map_err(|e| E::Invalid(e.to_string()))?;
    provider::authorize_root(&RootPolicy {
        provider: &req.preset_id,
        role: ProcessKind::Root,
        isolation: isolation_mode,
        permission: permission_mode,
        custom_script: req
            .custom_cmd
            .as_deref()
            .is_some_and(|cmd| !cmd.trim().is_empty()),
        trusted_custom_script: true,
        has_reference_dirs: !req.reference_dirs.is_empty(),
    })?;
    let gate = PolicyGate::new(PolicyContext {
        kind: ProcessKind::Root,
        cap_mask: CapMask::for_kind(ProcessKind::Root),
        permission_mode,
        isolation_mode,
        scope,
    })
    .map_err(|err| E::Invalid(err.to_string()))?;
    if req.preset_id == "shell"
        && !matches!(
            gate.evaluate_command(&req.prompt, repo_root),
            GateDecision::Allow
        )
    {
        return Err(E::Forbidden(
            "Root shell initial command blocked by policy (approval required or read-only reference)"
                .into(),
        ));
    }
    Ok((permission_mode, isolation_mode, ref_strings, gate))
}
