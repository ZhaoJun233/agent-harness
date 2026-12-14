use super::{Worktree, git, layout};
use crate::artifacts::{ArtifactError as E, Result};
use lockbay_store::{Binding, WorktreeTasks};
use std::io;

pub(super) struct Tasks {
    id: String,
    boards: Vec<(WorktreeTasks, Vec<Binding>)>,
}
impl Tasks {
    pub(super) fn guard(t: &Worktree, remove: bool) -> Result<Self> {
        let mut boards = Vec::new();
        for zone in [".lockbay", ".harness"] {
            let state = t.repo.join(zone);
            layout::plain(&state)?;
            let database = state.join("blackboard.db");
            for name in [
                "blackboard.db",
                "blackboard.db-wal",
                "blackboard.db-shm",
                "blackboard.db-journal",
            ] {
                layout::plain(&state.join(name))?;
            }
            let board = WorktreeTasks::open(&database).map_err(io::Error::other)?;
            let bindings = board
                .bindings(&t.id.to_string())
                .map_err(io::Error::other)?;
            for b in &bindings {
                if matches!(
                    b.status.as_str(),
                    "RUNNING" | "VERIFYING" | "WAITING_APPROVAL"
                ) {
                    return Err(E::Conflict(format!(
                        "Cannot operate on active worktree: {}",
                        t.id
                    )));
                }
                if remove && b.dependent {
                    let tip = b.snapshot.clone().unwrap_or_else(|| t.reference());
                    if b.status != "COMPLETED"
                        || (b.snapshot.is_some() && !git::oid(&tip))
                        || !git::run(&t.repo, &["merge-base", "--is-ancestor", &tip, "HEAD"])?
                            .status
                            .success()
                    {
                        return Err(E::Conflict(format!(
                            "Worktree {} has unfinished dependents",
                            t.id
                        )));
                    }
                }
            }
            boards.push((board, bindings));
        }
        Ok(Self {
            id: t.id.to_string(),
            boards,
        })
    }
    pub(super) fn release(self) -> Result<Vec<serde_json::Value>> {
        let mut events = Vec::new();
        for (board, bindings) in self.boards {
            events.extend(
                board
                    .release(&self.id, &bindings)
                    .map_err(io::Error::other)?,
            );
        }
        Ok(events)
    }
}

pub struct Removal(Tasks);

impl Worktree {
    pub fn prepare_remove(&self) -> Result<Removal> {
        let tasks = Tasks::guard(self, true)?;
        super::teardown::remove(self)?;
        Ok(Removal(tasks))
    }
}

impl Removal {
    pub fn publish(self) -> Result<(super::Removed, Vec<serde_json::Value>)> {
        Ok((
            super::Removed {
                worktree_id: self.0.id.clone(),
                removed: true,
            },
            self.0.release()?,
        ))
    }
}
