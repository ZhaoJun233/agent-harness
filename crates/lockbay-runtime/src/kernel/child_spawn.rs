use super::{
    child_monitor::{ChildMeta, ChildMonitorSpec, spawn_child_monitors},
    child_prep::{
        build_child_env, ensure_skills_index, prepare_child_cwd, resolve_child_spec,
        rollback_child_spawn,
    },
    child_proc::{ExecClock, LiveChild},
    fork::{MAX_CONCURRENT_CHILDREN_PER_GOAL, validate_fork_limits},
    rpc_wire::KernelNotice,
    service::KernelInner,
    token::{NewTokenClaims, ProcessClaims},
    wire::ProcessView,
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    git_exec::tree,
    manual::Terminals,
    tasks::{logs::db_path, map_board_err},
};
use lockbay_core::{CapMask, ContextMode, IsolationMode, ProcessId, ProcessKind, ProcessState};
use lockbay_store::{Blackboard, NewProcess, ProcessStatePatch};
use std::{
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, Mutex, atomic::AtomicBool},
};

pub(super) struct ChildSpawnInput {
    pub kind: ProcessKind,
    pub context_mode: ContextMode,
    pub prompt: String,
    pub preset_id: Option<String>,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub custom_cmd: Option<String>,
    pub summary_context: Option<String>,
    pub max_exec_ms: Option<u64>,
    pub snapshot_commit: Option<String>,
    pub extra_env: Vec<(String, String)>,
}

pub(super) fn spawn_child(
    inner: &Arc<KernelInner>,
    claims: &ProcessClaims,
    repo_root: &Path,
    terminals: Terminals,
    input: ChildSpawnInput,
) -> Result<ProcessView> {
    let prompt = input.prompt.trim().to_owned();
    if prompt.is_empty() {
        return Err(E::Invalid("child prompt must be non-empty".into()));
    }
    let live_ids = inner.children.live_ids_for_goal(&claims.goal_id);
    let next_depth = validate_fork_limits(claims.depth, live_ids.len())?;
    let db = db_path(repo_root)?;
    let board = Blackboard::new(&db).map_err(map_board_err)?;
    let goal = board
        .get_goal(&claims.goal_id)
        .map_err(map_board_err)?
        .ok_or_else(|| E::Missing(format!("Goal not found: {}", claims.goal_id)))?;
    if goal.state.is_terminal() {
        return Err(E::Conflict(format!("Goal {} is terminal", claims.goal_id)));
    }
    let parent = board
        .get_process(&claims.process_id)
        .map_err(map_board_err)?
        .ok_or_else(|| E::Missing(format!("Parent process not found: {}", claims.process_id)))?;
    if !parent.state.is_live() {
        return Err(E::Conflict("Parent process is no longer live".into()));
    }
    drop(board);

    let spec = resolve_child_spec(
        repo_root,
        &parent,
        input.preset_id,
        (input.model_name, input.reasoning_effort),
        input.custom_cmd.as_deref(),
    )?;
    let proc_id: ProcessId = format!("proc-{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
        .parse()
        .map_err(|_| E::Invalid("failed to allocate process_id".into()))?;
    let live_now = inner.children.live_ids_for_goal(&claims.goal_id);
    let _spawn_guard = inner.spawning.try_reserve_child(
        proc_id.clone(),
        claims.goal_id.clone(),
        &live_now,
        MAX_CONCURRENT_CHILDREN_PER_GOAL,
    )?;
    let (cwd, worktree_path, created_wt) = prepare_child_cwd(input.kind, repo_root, &proc_id)?;
    let isolation_mode = if input.kind == ProcessKind::Worker {
        IsolationMode::Worktree
    } else {
        IsolationMode::SharedReadOnly
    };
    let cap_mask = CapMask::for_kind(input.kind);
    let token = inner
        .tokens
        .issue(NewTokenClaims {
            workspace_id: claims.workspace_id.clone(),
            goal_id: claims.goal_id.clone(),
            process_id: proc_id.clone(),
            kind: input.kind,
            cap_mask,
            depth: next_depth,
        })
        .map_err(|err| {
            if let Some(wt) = created_wt.as_ref() {
                let _ = wt.remove_for_retry();
            }
            E::Invalid(err.to_string())
        })?;

    let mut board = Blackboard::new(&db).map_err(map_board_err)?;
    board
        .create_process(&NewProcess {
            process_id: proc_id.clone(),
            goal_id: claims.goal_id.clone(),
            parent_id: Some(claims.process_id.clone()),
            kind: input.kind,
            isolation_mode,
            context_mode: input.context_mode,
            cap_mask,
            depth: next_depth,
            generation: 1,
            preset_id: spec.preset_id.clone(),
            model_name: spec.model_name.clone(),
            reasoning_effort: spec.reasoning_effort.clone(),
            worktree_path: worktree_path.clone(),
        })
        .map_err(map_board_err)?;
    let running = board
        .update_process_state(
            &proc_id,
            &ProcessStatePatch {
                next_state: ProcessState::Running,
                worktree_path: None,
                snapshot_commit: input.snapshot_commit,
                exit_summary: None,
            },
        )
        .map_err(map_board_err)?;
    drop(board);

    let skills_index = ensure_skills_index(inner, repo_root, claims.goal_id.as_str());
    if let Err(err) = terminals.open_process_channel(proc_id.as_safe_id()) {
        rollback_child_spawn(
            inner,
            &db,
            &claims.workspace_id,
            &proc_id,
            created_wt.as_ref(),
        );
        return Err(err);
    }
    let mut env = build_child_env(
        inner,
        claims,
        &proc_id,
        (input.kind, &spec, &skills_index),
        &token,
    );
    for (k, v) in input.extra_env {
        env.insert(k.into(), v.into());
    }
    let mut cmd = Command::new(&spec.exe);
    cmd.args(&spec.args)
        .current_dir(&cwd)
        .env_clear()
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    tree::prepare(&mut cmd);
    let mut child = cmd.spawn().map_err(|err| {
        rollback_child_spawn(
            inner,
            &db,
            &claims.workspace_id,
            &proc_id,
            created_wt.as_ref(),
        );
        E::Io(err)
    })?;
    let mut guard = tree::attach(&child);
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        tree::kill(&mut child, &mut guard);
        rollback_child_spawn(
            inner,
            &db,
            &claims.workspace_id,
            &proc_id,
            created_wt.as_ref(),
        );
        return Err(E::Io(std::io::Error::other("missing child stdio pipes")));
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let mut live = LiveChild {
        process_id: proc_id.clone(),
        goal_id: claims.goal_id.clone(),
        workspace_id: claims.workspace_id.clone(),
        db_path: db.clone(),
        cancel: Arc::clone(&cancel),
        clock: ExecClock::start_running(),
        max_exec_ms: input.max_exec_ms,
        stdin: Some(stdin),
        child,
        guard,
    };
    let initial = match input
        .summary_context
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(ctx) => format!("[CONTEXT] {ctx}\n{prompt}"),
        None => prompt,
    };
    let _ = live.send_line(&initial);
    inner
        .children
        .insert(proc_id.clone(), Arc::new(Mutex::new(live)));
    spawn_child_monitors(
        inner,
        ChildMonitorSpec {
            meta: ChildMeta {
                workspace_id: claims.workspace_id.clone(),
                goal_id: claims.goal_id.clone(),
                proc_id,
                kind: input.kind,
                preset_id: spec.preset_id,
                repo_root: repo_root.to_path_buf(),
                db_path: db,
                terminals,
                cancel,
            },
            stdout,
            stderr,
        },
    );
    let view = ProcessView::from(running);
    inner.emit(KernelNotice::ProcessUpdated {
        workspace_id: claims.workspace_id.clone(),
        payload: view.clone(),
    });
    Ok(view)
}
