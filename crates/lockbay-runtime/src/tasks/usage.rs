use super::{Blackboard, CreateTask, E, Result, TaskBoard, TaskSpec, logs, map_board_err};
pub use lockbay_store::usage::{Charge, Limits, Receipt, Usage};
use std::path::Path;

impl TaskBoard<'_> {
    pub fn receipts(&self, task: &str, offset: u32) -> Result<Vec<Receipt>> {
        open(self.repo)?
            .receipts(task, offset)
            .map_err(map_board_err)
    }

    pub fn create(&self, input: CreateTask) -> Result<TaskSpec> {
        self.prepare_create(input, Limits::default())?()
    }

    pub fn create_metered(&self, input: CreateTask, limits: &Limits) -> Result<TaskSpec> {
        self.prepare_create(input, limits.clone())?()
    }
}

pub(super) fn check_delete(board: &Blackboard, task: &str) -> Result<()> {
    if board.usage(task).map_err(map_board_err)?.pending() {
        return Err(E::Conflict("Usage settlement pending".into()));
    }
    Ok(())
}

pub(crate) fn open(root: &Path) -> Result<Blackboard> {
    let path = logs::db_path(root)?;
    if !path.exists() {
        return Err(E::Missing("Task not found".into()));
    }
    Blackboard::new(&path).map_err(map_board_err)
}
