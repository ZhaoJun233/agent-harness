pub(crate) mod assets;
mod cleanup;
pub(crate) mod execution;
pub(crate) mod journal;
pub(crate) mod logs;
mod recovery;
pub mod usage;
mod wire;
pub(crate) use recovery::recover;

use crate::{
    Agents,
    artifacts::{ArtifactError as E, Result},
    worktrees::Worktree,
};
use lockbay_core::{SafeId, is_catastrophic_command};
use lockbay_store::{Blackboard, BoardError, NewTask, TaskStatus};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
pub use wire::{
    CreateTask, DeletedTask, DesignAssets, RetryTask, TaskDeletedPayload, TaskLog, TaskSpec,
    TaskStatus as WireTaskStatus, VerifyCmdPatch,
};

fn normalize_id_key(value: &str) -> String {
    if cfg!(any(windows, target_os = "macos")) {
        value.to_ascii_lowercase()
    } else {
        value.to_owned()
    }
}

pub(crate) fn map_board_err(err: BoardError) -> E {
    match err {
        BoardError::NotFound(msg) => E::Missing(msg),
        BoardError::Validation(msg) => E::Invalid(msg),
        BoardError::Conflict(msg) => E::Conflict(msg),
        BoardError::Store(e) => E::Io(std::io::Error::other(e)),
    }
}

fn validate_verify_cmd(verify_cmd: Option<&str>) -> Result<()> {
    if let Some(cmd) = verify_cmd
        && !cmd.trim().is_empty()
        && is_catastrophic_command(cmd)
    {
        return Err(E::Forbidden("Blocked catastrophic system command".into()));
    }
    Ok(())
}

pub struct TaskBoard<'a> {
    repo: &'a Path,
    active_worktrees: HashSet<String>,
}

impl<'a> TaskBoard<'a> {
    pub fn new(repo: &'a Path, agents: &Agents) -> Self {
        let active_worktrees = agents
            .agents
            .iter()
            .filter(|s| matches!(s.status, "RUNNING" | "WAITING_APPROVAL" | "VERIFYING"))
            .filter_map(|slot| slot.worktree_id.as_deref())
            .map(normalize_id_key)
            .collect();
        Self {
            repo,
            active_worktrees,
        }
    }

    pub fn list(&self) -> Result<Vec<TaskSpec>> {
        let path = logs::db_path(self.repo)?;
        if !path.exists() {
            return Ok(Vec::new());
        }
        let board = Blackboard::new(&path).map_err(map_board_err)?;
        let tasks = board.list().map_err(map_board_err)?;
        Ok(tasks.into_iter().map(TaskSpec::from).collect())
    }

    pub fn prepare_create(
        &self,
        input: CreateTask,
        limits: usage::Limits,
    ) -> Result<impl FnOnce() -> Result<TaskSpec> + use<>> {
        validate_verify_cmd(input.verify_cmd.as_deref())?;
        let path = logs::db_path(self.repo)?;
        let mut board = Blackboard::new(&path).map_err(map_board_err)?;
        if !input.depends_on.is_empty() {
            let by_id: HashMap<String, _> = board
                .list()
                .map_err(map_board_err)?
                .into_iter()
                .map(|t| (t.task_id.clone(), t))
                .collect();
            for dep_id in &input.depends_on {
                if let Some(parent) = by_id.get(dep_id)
                    && parent.status == TaskStatus::Completed
                {
                    Worktree::validate_parent_inheritable(
                        self.repo,
                        &parent.task_id,
                        parent.snapshot_commit.as_deref(),
                        parent.worktree_id.as_deref(),
                    )?;
                }
            }
        }
        let task_id = uuid::Uuid::new_v4().simple().to_string()[..12].to_owned();
        Ok(move || {
            let created = board
                .create_metered(
                    &NewTask {
                        task_id,
                        title: input.title,
                        prompt: input.prompt,
                        design_assets: input.design_assets.map(Into::into),
                        verify_cmd: input.verify_cmd,
                        depends_on: input.depends_on,
                    },
                    &limits,
                )
                .map_err(map_board_err)?;
            Ok(created.into())
        })
    }

    pub fn read_log(&self, task_id: &SafeId) -> Result<TaskLog> {
        let path = logs::db_path(self.repo)?;
        let id_str = task_id.to_string();
        if !path.exists() {
            return Err(E::Missing(format!("Task not found: {id_str}")));
        }
        let board = Blackboard::new(&path).map_err(map_board_err)?;
        if board.get(&id_str).map_err(map_board_err)?.is_none() {
            return Err(E::Missing(format!("Task not found: {id_str}")));
        }
        let log = logs::read_clean(&path, task_id)?;
        Ok(TaskLog {
            task_id: id_str,
            log,
        })
    }

    fn resolve_cleanup_worktree(
        &self,
        bound: &Option<String>,
        task_id: &SafeId,
    ) -> Result<Option<SafeId>> {
        if let Some(raw) = bound {
            let parsed = raw
                .parse::<SafeId>()
                .map_err(|e| E::Invalid(format!("worktree_id: {e}")))?;
            return Ok(Some(parsed));
        }
        if Worktree::has_owned_artifact(self.repo, task_id)? {
            return Ok(Some(task_id.clone()));
        }
        Ok(None)
    }
}
