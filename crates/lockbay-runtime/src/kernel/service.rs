use super::{
    model::{resolve_model_name, resolve_reasoning_effort},
    paths::{CanonicalReadOnlyPath, PathScope},
    policy_gate::{PolicyContext, PolicyGate},
    root_guard::{LiveRoot, RootConfig, spawn_root},
    rpc_wire::{KernelNotice, TranscriptEventView},
    token::ProcessTokenRegistry,
    wire::{CreateGoalRequest, GoalView},
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    manual::Terminals,
    mcp_hub::McpHub,
    skills::{SkillRegistry, write_index_file},
    tasks::{logs::db_path, map_board_err},
};
use lockbay_core::{CapMask, GoalId, GoalState, IsolationMode, PermissionMode, ProcessKind};
use lockbay_store::{Blackboard, NewGoal, NewTranscriptEvent, usage::Limits};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::broadcast;

pub type KernelNotify = Arc<dyn Fn(KernelNotice) + Send + Sync>;

pub(super) struct KernelInner {
    pub data_dir: PathBuf,
    pub api_port: u16,
    pub tokens: Arc<ProcessTokenRegistry>,
    pub mcp_hub: Arc<McpHub>,
    pub roots: Mutex<HashMap<GoalId, Arc<Mutex<LiveRoot>>>>,
    pub transcripts: Mutex<HashMap<GoalId, broadcast::Sender<TranscriptEventView>>>,
    pub transcript_io: Mutex<()>,
    pub notify: Mutex<Option<KernelNotify>>,
}

impl KernelInner {
    pub(super) fn emit(&self, notice: KernelNotice) {
        if let Ok(guard) = self.notify.lock()
            && let Some(cb) = guard.as_ref()
        {
            cb(notice);
        }
    }

    pub(super) fn transcript_tx(&self, goal_id: &GoalId) -> broadcast::Sender<TranscriptEventView> {
        let mut guard = self.transcripts.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .entry(goal_id.clone())
            .or_insert_with(|| broadcast::channel(512).0)
            .clone()
    }

    /// 串行化 SQLite 落盘与广播发布，杜绝多线程并发写库时 `seq` 乱序广播。
    pub(super) fn append_and_publish_transcript(
        &self,
        db_path: &Path,
        ev: &NewTranscriptEvent,
    ) -> Result<TranscriptEventView> {
        let _guard = self.transcript_io.lock().unwrap_or_else(|e| e.into_inner());
        let mut board = Blackboard::new(db_path).map_err(map_board_err)?;
        let stored = board.append_transcript(ev).map_err(map_board_err)?;
        let view = TranscriptEventView::from(stored);
        let _ = self.transcript_tx(&ev.goal_id).send(view.clone());
        Ok(view)
    }

    pub(super) fn prune_transcript_if_idle(&self, goal_id: &GoalId) {
        let mut guard = self.transcripts.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .get(goal_id)
            .is_some_and(|tx| tx.receiver_count() == 0)
        {
            guard.remove(goal_id);
        }
    }
}

#[derive(Clone)]
pub struct AgentOsKernel {
    pub(super) inner: Arc<KernelInner>,
}

impl AgentOsKernel {
    pub fn new(data_dir: PathBuf, api_port: u16, notify: Option<KernelNotify>) -> Self {
        let mcp_hub = McpHub::from_data_dir(&data_dir).unwrap_or_else(|_| McpHub::new(Vec::new()));
        Self {
            inner: Arc::new(KernelInner {
                data_dir,
                api_port,
                tokens: Arc::new(ProcessTokenRegistry::new()),
                mcp_hub: Arc::new(mcp_hub),
                roots: Mutex::new(HashMap::new()),
                transcripts: Mutex::new(HashMap::new()),
                transcript_io: Mutex::new(()),
                notify: Mutex::new(notify),
            }),
        }
    }

    pub fn create_goal(
        &self,
        workspace_id: &str,
        repo_root: &Path,
        terminals: Terminals,
        req: CreateGoalRequest,
    ) -> Result<GoalView> {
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

        let model_name = resolve_model_name(
            &req.preset_id,
            req.model_name.as_deref(),
            req.custom_cmd.as_deref(),
        );
        let reasoning_effort =
            resolve_reasoning_effort(&req.preset_id, req.reasoning_effort.as_deref())?;
        let goal_id: GoalId = format!("goal-{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
            .parse()
            .map_err(|_| E::Invalid("failed to allocate goal_id".into()))?;
        let limits = req
            .usage_limits
            .as_ref()
            .map(Limits::from)
            .unwrap_or_default();

        let db = db_path(repo_root)?;
        let mut board = Blackboard::new(&db).map_err(map_board_err)?;
        let goal = board
            .create_goal(&NewGoal {
                goal_id: goal_id.clone(),
                workspace_id: workspace_id.to_owned(),
                title: req.title,
                prompt: req.prompt.clone(),
                permission_mode,
                isolation_mode,
                model_name: model_name.clone(),
                reasoning_effort: reasoning_effort.clone(),
                reference_dirs: ref_strings,
                usage_limits: limits,
            })
            .map_err(map_board_err)?;
        drop(board);

        let skills = SkillRegistry::load(&self.inner.data_dir, Some(repo_root))
            .map_err(|err| E::Invalid(err.to_string()))?;
        let skills_index_path = repo_root
            .join(".lockbay/runtime")
            .join(goal_id.as_str())
            .join("skills-index.json");
        write_index_file(&skills.index(), &skills_index_path)
            .map_err(|err| E::Invalid(err.to_string()))?;

        let cfg = RootConfig {
            workspace_id: workspace_id.to_owned(),
            repo_root: repo_root.to_path_buf(),
            db_path: db,
            goal_id: goal_id.clone(),
            prompt: req.prompt.clone(),
            preset_id: req.preset_id,
            model_name,
            reasoning_effort,
            custom_cmd: req.custom_cmd,
            isolation_mode,
            skills_index_path,
            max_turns: req.max_turns.unwrap_or(32).max(1),
            context_threshold_pct: req.context_threshold_pct.unwrap_or(80).clamp(10, 100),
            terminals,
        };
        let spawned = spawn_root(&self.inner, cfg, 1, &req.prompt);
        let (_live, root_proc) = match spawned {
            Ok(pair) => pair,
            Err(err) => {
                if let Ok(mut b) = Blackboard::new(&db_path(repo_root)?) {
                    let _ = b.update_goal_state(&goal_id, GoalState::Failed);
                }
                return Err(err);
            }
        };
        let view = GoalView::from_record(goal, Some(root_proc.process_id));
        self.inner.emit(KernelNotice::GoalUpdated {
            workspace_id: workspace_id.to_owned(),
            payload: view.clone(),
        });
        Ok(view)
    }

    pub fn list_goals(&self, workspace_id: &str, repo_root: &Path) -> Result<Vec<GoalView>> {
        let db = db_path(repo_root)?;
        if !db.exists() {
            return Ok(Vec::new());
        }
        let board = Blackboard::new(&db).map_err(map_board_err)?;
        let goals = board
            .list_goals(Some(workspace_id))
            .map_err(map_board_err)?;
        let roots = self.inner.roots.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::with_capacity(goals.len());
        for rec in goals {
            let live_pid = roots
                .get(&rec.goal_id)
                .and_then(|r| r.lock().ok().map(|l| l.process_id.to_string()));
            out.push(GoalView::from_record(rec, live_pid));
        }
        Ok(out)
    }
}
