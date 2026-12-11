use super::{
    lifecycle::{OnExit, slot},
    scheduler::Worker,
    scope::TaskOwner,
    *,
};
use crate::{
    tasks::{TaskSpec, assets},
    worktrees::Worktree,
};
use lockbay_store::Step;
use std::{path::Path, sync::atomic::Ordering};

pub(super) struct Execution<'a> {
    pub worker: &'a Worker,
    pub task: TaskSpec,
    pub owner: TaskOwner,
    pub token: Uuid,
    pub stop: Arc<AtomicBool>,
    pub done: Completion,
}
enum Outcome {
    Done(String, String),
    Failed(String),
    Deferred,
}

impl Execution<'_> {
    pub(super) fn checkpoint(&self) -> Result<()> {
        if self.stop.load(Ordering::Acquire) || self.worker.stopping.load(Ordering::Acquire) {
            return Err(E::Conflict("Cancelled".into()));
        }
        Ok(())
    }
    pub(super) fn perform(self) -> bool {
        let _done = OnExit(self.done.clone());
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.execute()))
            .unwrap_or_else(|_| Err(std::io::Error::other("Task worker failed").into()));
        self.worker.hub.with_board(|| {
            let w = self.worker;
            let mut s = w.hub.state();
            s.cancel(&w.agent);
            let result = match (self.checkpoint(), result) {
                (Err(_), Err(e)) if e.to_string() != "Cancelled" => {
                    Ok(Outcome::Failed(format!("Cancelled; {e}")))
                }
                (Err(_), _) => Ok(Outcome::Failed("Cancelled".into())),
                (Ok(()), outcome) => outcome,
            };
            let deferred = matches!(&result, Ok(Outcome::Deferred));
            let mut idle = slot(&w.agent, w.config.preset_id, "IDLE");
            let failure;
            let step = match &result {
                Ok(Outcome::Done(summary, sha)) => Step::Finish {
                    summary,
                    snapshot: Some(sha),
                },
                Ok(Outcome::Deferred) => Step::Defer,
                Ok(Outcome::Failed(summary)) => Step::Finish {
                    summary,
                    snapshot: None,
                },
                Err(e) => {
                    failure = e.to_string();
                    idle.status = "FAILED";
                    idle.last_error = Some(failure.clone());
                    Step::Finish {
                        summary: &failure,
                        snapshot: None,
                    }
                }
            };
            if let Err(e) = self.owner.update(step, &w.ctx.notify) {
                idle.status = "FAILED";
                idle.last_error = Some(e.to_string());
            }
            s.runs.remove(&w.agent);
            s.slot(idle, &w.ctx.notify);
            deferred
        })
    }
    fn execute(&self) -> Result<Outcome> {
        self.checkpoint()?;
        let w = self.worker;
        let id = self
            .task
            .task_id
            .parse::<SafeId>()
            .map_err(|e| E::Invalid(e.to_string()))?;
        let tree = Worktree::locate(&w.ctx.root, &id)?;
        let ready = w.hub.with_board(|| self.prepare(&tree))?;
        if !ready {
            return Ok(Outcome::Deferred);
        }
        let (success, message) = self.rounds(&id, tree.planned_path())?;
        self.checkpoint()?;
        if !success {
            return Ok(Outcome::Failed(message));
        }
        let snapshot = w.hub.with_board(|| {
            self.checkpoint()?;
            tree.complete_snapshot()
        })?;
        Ok(Outcome::Done(message, snapshot))
    }
    fn prepare(&self, tree: &Worktree) -> Result<bool> {
        self.checkpoint()?;
        let w = self.worker;
        let parents = w.queue.parents(&self.task.depends_on)?;
        let Some(base) = tree.execution_base(&parents)? else {
            return Ok(false);
        };
        tree.create(Some(&base))?;
        let path = tree.planned_path();
        let result = (|| {
            if let Some(assets) = &self.task.design_assets {
                assets::materialize(&w.ctx.root, path, assets)?;
            }
            let mut s = w.hub.state();
            self.checkpoint()?;
            let run = s
                .runs
                .get_mut(&w.agent)
                .ok_or_else(|| E::Conflict("Cancelled".into()))?;
            run.cwd = path.into();
            let name = path
                .to_str()
                .ok_or_else(|| E::Invalid("Invalid worktree path".into()))?;
            self.owner.update(
                Step::Bind {
                    path: name,
                    base: &base,
                },
                &w.ctx.notify,
            )?;
            let mut v = slot(&w.agent, w.config.preset_id, "RUNNING");
            v.worktree_id = Some(self.task.task_id.clone());
            v.current_task_id = v.worktree_id.clone();
            v.worktree_path = Some(name.into());
            s.slot(v, &w.ctx.notify);
            Ok(true)
        })();
        if result.is_err()
            && let Err(e) = tree.remove()
        {
            return Err(E::Conflict(format!(
                "Task preparation failed; rollback cleanup pending: {e}"
            )));
        }
        result
    }
    pub(super) fn permit(&self, cmd: &str, cwd: &Path) -> Result<bool> {
        let w = self.worker;
        let rx = {
            let mut s = w.hub.state();
            self.checkpoint()?;
            let gate = s.worker_gate(&w.agent, cmd, cwd)?;
            if gate.is_some()
                && let Some(p) =
                    s.pending.iter().rev().find(|p| {
                        p.request.agent_id == w.agent && matches!(p.reply, Answer::Worker(_))
                    })
            {
                let message = format!(
                    "\r\n[Policy PAUSED] Awaiting approval ({}): {}\r\n",
                    p.request.request_id, p.request.reason
                );
                s.output(&w.agent, message);
            }
            gate
        };
        let Some(rx) = rx else { return Ok(true) };
        let allowed = rx
            .recv_timeout(std::time::Duration::from_secs(3600))
            .unwrap_or(false);
        self.checkpoint()?;
        w.hub.state().output(
            &w.agent,
            if allowed {
                "\r\n[Policy APPROVED] Continuing execution.\r\n"
            } else {
                "\r\n[Policy DENIED] Command rejected.\r\n"
            }
            .into(),
        );
        Ok(allowed)
    }
}
