use super::{TaskSpec, logs, map_board_err};
use crate::artifacts::{ArtifactError as E, Result};
use lockbay_store::{Attempt, Blackboard, ExecutionTime, Step, TaskRecord};
use std::{
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

pub(crate) struct Queue {
    pub(crate) root: PathBuf,
    pub(crate) path: PathBuf,
    root_id: same_file::Handle,
    db_id: same_file::Handle,
    connection: Mutex<Blackboard>,
}
impl Queue {
    pub(crate) fn open(root: &Path) -> Result<Self> {
        let path = logs::db_path(root)?;
        let db = Blackboard::new(&path).map_err(map_board_err)?;
        Ok(Self {
            root: root.into(),
            root_id: same_file::Handle::from_path(root)?,
            db_id: same_file::Handle::from_path(&path)?,
            path,
            connection: Mutex::new(db),
        })
    }
    fn connection(&self) -> Result<MutexGuard<'_, Blackboard>> {
        if same_file::Handle::from_path(&self.root)? != self.root_id
            || logs::db_path(&self.root)? != self.path
            || same_file::Handle::from_path(&self.path)? != self.db_id
        {
            return Err(E::Conflict(
                "Workspace or task database was replaced".into(),
            ));
        }
        Ok(self.connection.lock().unwrap_or_else(|e| e.into_inner()))
    }
    pub(crate) fn claim(&self, id: &str, skip: &[String]) -> Result<Option<TaskSpec>> {
        Ok(self
            .connection()?
            .claim(id, skip)
            .map_err(map_board_err)?
            .map(Into::into))
    }
    pub(crate) fn advance(&self, attempt: &Attempt, step: Step<'_>) -> Result<TaskSpec> {
        Ok(self
            .connection()?
            .advance(attempt, step)
            .map_err(map_board_err)?
            .into())
    }
    pub(crate) fn execution_time(&self, owner: &Attempt) -> Result<ExecutionTime> {
        self.connection()?
            .execution_time(owner)
            .map_err(map_board_err)
    }
    pub(crate) fn usage(&self, task: &str) -> Result<super::usage::Usage> {
        self.connection()?.usage(task).map_err(map_board_err)
    }
    pub(crate) fn meter<T>(&self, process: impl FnOnce(&mut Blackboard) -> Result<T>) -> Result<T> {
        process(&mut *self.connection()?)
    }
    pub(crate) fn save_execution_time(&self, owner: &Attempt, used: ExecutionTime) -> Result<()> {
        self.connection()?
            .save_execution_time(owner, used)
            .map_err(map_board_err)
    }
    pub(crate) fn parents(&self, deps: &[String]) -> Result<Vec<TaskRecord>> {
        let db = self.connection()?;
        deps.iter()
            .map(|id| {
                db.get(id)
                    .map_err(map_board_err)?
                    .filter(|t| t.status == lockbay_store::TaskStatus::Completed)
                    .ok_or_else(|| {
                        E::Invalid(format!(
                            "Dependency task '{id}' is missing or not completed"
                        ))
                    })
            })
            .collect()
    }
}
