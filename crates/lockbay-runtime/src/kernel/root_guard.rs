use super::{
    model::{build_root_env, prepare_cwd, resolve_launch_command},
    root_monitor::{MonitorTarget, spawn_io_monitors},
    rpc_wire::KernelNotice,
    service::KernelInner,
    token::NewTokenClaims,
    wire::ProcessView,
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    git_exec::tree,
    manual::Terminals,
    tasks::map_board_err,
    worktrees::Worktree,
};
use lockbay_core::{
    CapMask, ContextMode, GoalId, IsolationMode, ProcessId, ProcessKind, ProcessState,
};
use lockbay_store::{Blackboard, NewProcess, ProcessStatePatch};
use std::{
    io::Write,
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

#[derive(Clone)]
pub(super) struct RootConfig {
    pub workspace_id: String,
    pub repo_root: PathBuf,
    pub db_path: PathBuf,
    pub goal_id: GoalId,
    pub prompt: String,
    pub preset_id: String,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub custom_cmd: Option<String>,
    pub isolation_mode: IsolationMode,
    pub skills_index_path: PathBuf,
    pub max_turns: u32,
    pub context_threshold_pct: u8,
    pub terminals: Terminals,
}

pub(super) struct LiveRoot {
    pub process_id: ProcessId,
    pub generation: u32,
    pub turns: u32,
    pub config: RootConfig,
    pub cancel: Arc<AtomicBool>,
    pub clock: super::child_proc::ExecClock,
    pub stdin: Option<ChildStdin>,
    pub child: Child,
    pub guard: tree::Guard,
}

impl LiveRoot {
    pub(super) fn send_line(&mut self, text: &str) -> Result<()> {
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(E::Conflict("Root process stdin closed".into()));
        };
        stdin.write_all(text.as_bytes())?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
        Ok(())
    }

    pub(super) fn kill_tree(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.clock.pause();
        self.stdin.take();
        tree::kill(&mut self.child, &mut self.guard);
    }
}

impl Drop for LiveRoot {
    fn drop(&mut self) {
        self.kill_tree();
    }
}

fn rollback_failed_spawn(
    inner: &Arc<KernelInner>,
    cfg: &RootConfig,
    proc_id: &ProcessId,
    wt: Option<&Worktree>,
    reason: &str,
) {
    inner.tokens.revoke_process(proc_id);
    if let Ok(mut board) = Blackboard::new(&cfg.db_path) {
        let _ = super::handoff::reap_in_db(
            inner,
            &mut board,
            &cfg.workspace_id,
            proc_id,
            (ProcessState::Failed, reason.to_owned()),
        );
    }
    if let Some(worktree) = wt {
        let _ = worktree.remove_for_retry();
    }
}

pub(super) fn spawn_root(
    inner: &Arc<KernelInner>,
    cfg: RootConfig,
    generation: u32,
    initial_input: &str,
) -> Result<(Arc<Mutex<LiveRoot>>, ProcessView)> {
    let proc_id: ProcessId = format!("proc-{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
        .parse()
        .map_err(|_| E::Invalid("failed to allocate process_id".into()))?;
    let _spawn_guard = inner
        .spawning
        .reserve_root(proc_id.clone(), cfg.goal_id.clone());
    let (exe, args) = resolve_launch_command(
        &cfg.repo_root,
        &cfg.preset_id,
        cfg.model_name.as_deref(),
        cfg.custom_cmd.as_deref(),
    )?;
    let (cwd, worktree_path, created_wt) = prepare_cwd(&cfg, &proc_id)?;
    let token = inner
        .tokens
        .issue(NewTokenClaims {
            workspace_id: cfg.workspace_id.clone(),
            goal_id: cfg.goal_id.clone(),
            process_id: proc_id.clone(),
            kind: ProcessKind::Root,
            cap_mask: CapMask::for_kind(ProcessKind::Root),
            depth: 0,
        })
        .map_err(|err| {
            if let Some(wt) = created_wt.as_ref() {
                let _ = wt.remove_for_retry();
            }
            E::Invalid(err.to_string())
        })?;

    let mut board = Blackboard::new(&cfg.db_path).map_err(map_board_err)?;
    board
        .create_process(&NewProcess {
            process_id: proc_id.clone(),
            goal_id: cfg.goal_id.clone(),
            parent_id: None,
            kind: ProcessKind::Root,
            isolation_mode: cfg.isolation_mode,
            context_mode: ContextMode::Persistent,
            cap_mask: CapMask::for_kind(ProcessKind::Root),
            depth: 0,
            generation,
            preset_id: cfg.preset_id.clone(),
            model_name: cfg.model_name.clone(),
            reasoning_effort: cfg.reasoning_effort.clone(),
            worktree_path,
        })
        .map_err(map_board_err)?;
    let running = board
        .update_process_state(
            &proc_id,
            &ProcessStatePatch {
                next_state: ProcessState::Running,
                worktree_path: None,
                snapshot_commit: None,
                exit_summary: None,
            },
        )
        .map_err(map_board_err)?;
    drop(board);

    if let Err(err) = cfg.terminals.open_process_channel(proc_id.as_safe_id()) {
        rollback_failed_spawn(inner, &cfg, &proc_id, created_wt.as_ref(), &err.to_string());
        return Err(err);
    }
    let env = build_root_env(&token, inner.api_port, &cfg, &proc_id);

    let mut cmd = Command::new(&exe);
    cmd.args(&args)
        .current_dir(&cwd)
        .env_clear()
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    tree::prepare(&mut cmd);
    let mut child = cmd.spawn().map_err(|err| {
        rollback_failed_spawn(inner, &cfg, &proc_id, created_wt.as_ref(), &err.to_string());
        E::Io(err)
    })?;
    let mut guard = tree::attach(&child);
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        tree::kill(&mut child, &mut guard);
        rollback_failed_spawn(
            inner,
            &cfg,
            &proc_id,
            created_wt.as_ref(),
            "missing root stdio pipes",
        );
        return Err(E::Io(std::io::Error::other("missing root stdio pipes")));
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let mut live = LiveRoot {
        process_id: proc_id.clone(),
        generation,
        turns: 1,
        config: cfg.clone(),
        cancel: Arc::clone(&cancel),
        clock: super::child_proc::ExecClock::start_running(),
        stdin: Some(stdin),
        child,
        guard,
    };
    let _ = live.send_line(initial_input);
    let live_arc = Arc::new(Mutex::new(live));
    {
        let mut roots = inner.roots.lock().unwrap_or_else(|e| e.into_inner());
        roots.insert(cfg.goal_id.clone(), Arc::clone(&live_arc));
    }
    spawn_io_monitors(
        inner,
        &cfg,
        MonitorTarget {
            proc_id,
            generation,
            cancel,
            stdout,
            stderr,
        },
    );
    let view = ProcessView::from(running);
    inner.emit(KernelNotice::ProcessUpdated {
        workspace_id: cfg.workspace_id,
        payload: view.clone(),
    });
    Ok((live_arc, view))
}
