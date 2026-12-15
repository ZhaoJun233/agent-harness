use super::{
    handoff::reap_in_db,
    model::{resolve_launch_command, resolve_model_name, resolve_reasoning_effort},
    paths::{CanonicalReadOnlyPath, PathScope},
    policy_gate::{PolicyContext, PolicyGate},
    service::KernelInner,
    token::{ProcessClaims, child_process_env},
    wire::CreateGoalRequest,
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    skills::{SkillRegistry, write_index_file},
    worktrees::Worktree,
};
use lockbay_core::{
    CapMask, IsolationMode, PermissionMode, ProcessId, ProcessKind, ProcessState, RedactedSecret,
};
use lockbay_store::{Blackboard, ProcessRecord};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
};

pub(super) struct ResolvedChildSpec {
    pub preset_id: String,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub exe: PathBuf,
    pub args: Vec<String>,
}

pub(super) fn resolve_child_spec(
    repo_root: &Path,
    parent: &ProcessRecord,
    preset_override: Option<String>,
    model_effort: (Option<String>, Option<String>),
    custom_cmd: Option<&str>,
) -> Result<ResolvedChildSpec> {
    let preset_id = preset_override.unwrap_or_else(|| parent.preset_id.clone());
    if !matches!(
        preset_id.as_str(),
        "claude" | "codex" | "gemini" | "shell" | "custom"
    ) {
        return Err(E::Invalid(format!("Unsupported preset_id '{preset_id}'")));
    }
    let (model_override, effort_override) = model_effort;
    let model_name = resolve_model_name(
        &preset_id,
        model_override.as_deref().or(parent.model_name.as_deref()),
        custom_cmd,
    );
    let reasoning_effort = resolve_reasoning_effort(
        &preset_id,
        effort_override
            .as_deref()
            .or(parent.reasoning_effort.as_deref()),
    )?;
    let (exe, args) =
        resolve_launch_command(repo_root, &preset_id, model_name.as_deref(), custom_cmd)?;
    Ok(ResolvedChildSpec {
        preset_id,
        model_name,
        reasoning_effort,
        exe,
        args,
    })
}

pub(super) fn prepare_child_cwd(
    kind: ProcessKind,
    repo_root: &Path,
    proc_id: &ProcessId,
) -> Result<(PathBuf, Option<String>, Option<Worktree>)> {
    if kind == ProcessKind::Worker {
        if !repo_root.join(".git").exists() {
            return Err(E::Invalid(
                "worker worktree isolation requires a Git repository".into(),
            ));
        }
        let wt = Worktree::locate(repo_root, proc_id.as_safe_id())?;
        wt.create(None)?;
        let path = wt.planned_path().to_path_buf();
        return Ok((path.clone(), Some(path.display().to_string()), Some(wt)));
    }
    Ok((repo_root.to_path_buf(), None, None))
}

pub(super) fn rollback_child_spawn(
    inner: &Arc<KernelInner>,
    db: &Path,
    ws_id: &str,
    proc_id: &ProcessId,
    wt: Option<&Worktree>,
) {
    inner.tokens.revoke_process(proc_id);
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

pub(super) fn ensure_skills_index(inner: &KernelInner, repo_root: &Path, goal_id: &str) -> PathBuf {
    let skills_index = repo_root
        .join(".lockbay/runtime")
        .join(goal_id)
        .join("skills-index.json");
    if !skills_index.is_file()
        && let Ok(reg) = SkillRegistry::load(&inner.data_dir, Some(repo_root))
    {
        let _ = write_index_file(&reg.index(), &skills_index);
    }
    skills_index
}

pub(super) fn build_child_env(
    inner: &KernelInner,
    claims: &ProcessClaims,
    proc_id: &ProcessId,
    meta: (ProcessKind, &ResolvedChildSpec, &Path),
    token: &RedactedSecret<String>,
) -> BTreeMap<OsString, OsString> {
    let (kind, spec, skills_index) = meta;
    let mut env = child_process_env(token);
    for (k, v) in [
        (
            "LOCKBAY_API_URL",
            format!("http://127.0.0.1:{}", inner.api_port),
        ),
        ("LOCKBAY_CLIENT_HEADER", "agent-kernel".into()),
        ("LOCKBAY_WORKSPACE_ID", claims.workspace_id.clone()),
        ("LOCKBAY_GOAL_ID", claims.goal_id.to_string()),
        ("LOCKBAY_PROCESS_ID", proc_id.to_string()),
        ("LOCKBAY_PARENT_PROCESS_ID", claims.process_id.to_string()),
        ("LOCKBAY_PROCESS_KIND", kind.as_str().into()),
        ("LOCKBAY_SKILLS_INDEX", skills_index.display().to_string()),
    ] {
        env.insert(k.into(), v.into());
    }
    if let Some(m) = &spec.model_name {
        env.insert("LOCKBAY_MODEL_NAME".into(), m.into());
    }
    if let Some(e) = &spec.reasoning_effort {
        env.insert("LOCKBAY_REASONING_EFFORT".into(), e.into());
    }
    env
}

pub(super) fn validate_goal_policy(
    repo_root: &Path,
    req: &CreateGoalRequest,
) -> Result<(PermissionMode, IsolationMode, Vec<String>)> {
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
    PolicyGate::new(PolicyContext {
        kind: ProcessKind::Root,
        cap_mask: CapMask::for_kind(ProcessKind::Root),
        permission_mode,
        isolation_mode,
        scope,
    })
    .map_err(|err| E::Invalid(err.to_string()))?;
    Ok((permission_mode, isolation_mode, ref_strings))
}
