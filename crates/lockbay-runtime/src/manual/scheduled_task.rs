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

fn resolve_outcome(
    checkpoint: Result<()>,
    result: Result<Outcome>,
    exhausted: bool,
) -> Result<Outcome> {
    if exhausted {
        return match result {
            Err(error) if !matches!(error, E::Cancelled) => Err(E::Conflict(format!(
                "{}; cleanup or accounting failed: {error}",
                budget::EXHAUSTED
            ))),
            _ => Ok(Outcome::Failed(budget::EXHAUSTED.into())),
        };
    }
    match (checkpoint, result) {
        (Err(_), Err(e)) if !matches!(e, E::Cancelled) => {
            Ok(Outcome::Failed(format!("Cancelled; {e}")))
        }
        (Err(_), _) => Ok(Outcome::Failed("Cancelled".into())),
        (Ok(()), outcome) => outcome,
    }
}

impl Execution<'_> {
    pub(super) fn checkpoint(&self) -> Result<()> {
        if self.stop.load(Ordering::Acquire) || self.worker.stopping.load(Ordering::Acquire) {
            return Err(E::Cancelled);
        }
        Ok(())
    }
    pub(super) fn perform(self) -> bool {
        let _done = OnExit(self.done.clone());
        // Keep the tree exclusive through publication of the verified SHA.
        let mut snapshot_guard = None;
        let result = crate::personal::with_caught_unwind(std::panic::AssertUnwindSafe(|| {
            self.execute(&mut snapshot_guard)
        }))
        .unwrap_or_else(|_| Err(std::io::Error::other("Task worker failed").into()));
        self.worker.hub.with_board(|| {
            let w = self.worker;
            let mut s = w.hub.state();
            s.cancel(&w.agent);
            let exhausted = s
                .budget_clock(&w.agent)
                .is_some_and(|clock| clock.exhausted());
            let result = resolve_outcome(self.checkpoint(), result, exhausted);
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
    fn execute<'a>(
        &'a self,
        snapshot_guard: &mut Option<tokio::sync::MutexGuard<'a, ()>>,
    ) -> Result<Outcome> {
        self.checkpoint()?;
        if self.load_budget()? {
            return Ok(Outcome::Failed(budget::EXHAUSTED.into()));
        }
        let w = self.worker;
        let id = self
            .task
            .task_id
            .parse::<SafeId>()
            .map_err(|e| E::Invalid(e.to_string()))?;
        let tree = {
            let _guard = w.hub.0.worktrees.blocking_lock();
            let tree = Worktree::locate(&w.ctx.root, &id)?;
            if !self.prepare(&tree)? {
                return Ok(Outcome::Deferred);
            }
            tree
        };
        let (success, message) = self.rounds(&id, tree.planned_path())?;
        self.checkpoint()?;
        if !success {
            return Ok(Outcome::Failed(message));
        }
        *snapshot_guard = Some(w.hub.0.worktrees.blocking_lock());
        self.checkpoint()?;
        let snapshot = tree.complete_snapshot()?;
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
        let bind = || {
            let mut s = w.hub.state();
            self.checkpoint()?;
            let run = s.runs.get_mut(&w.agent).ok_or(E::Cancelled)?;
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
        };
        let result = self
            .task
            .design_assets
            .as_ref()
            .map(|assets| assets::materialize(&w.ctx.root, path, assets))
            .transpose()
            .and_then(|_| w.hub.with_board(bind));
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
        let started = std::time::Instant::now();
        let allowed = loop {
            self.checkpoint()?;
            match rx.recv_timeout(std::time::Duration::from_millis(250)) {
                Ok(value) => break value,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    if started.elapsed().as_secs() < 3600 =>
                {
                    w.hub
                        .state()
                        .warn_meter(&w.agent, std::time::Instant::now());
                }
                Err(_) => break false,
            }
        };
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

#[cfg(test)]
mod tests {
    use super::{Outcome, resolve_outcome};
    use crate::artifacts::ArtifactError as E;

    #[test]
    fn exhausted_distinguishes_structured_cancelled_from_conflict_text() {
        let cancelled = resolve_outcome(Ok(()), Err(E::Cancelled), true);
        assert!(matches!(
            cancelled,
            Ok(Outcome::Failed(ref msg)) if msg == super::budget::EXHAUSTED
        ));
        let conflict = resolve_outcome(Ok(()), Err(E::Conflict("Cancelled".into())), true);
        assert!(matches!(
            conflict,
            Err(E::Conflict(ref msg)) if msg.contains("cleanup or accounting failed: Cancelled")
        ));
    }

    #[test]
    fn stopped_distinguishes_structured_cancelled_from_conflict_text() {
        let cancelled = resolve_outcome(Err(E::Cancelled), Err(E::Cancelled), false);
        assert!(matches!(
            cancelled,
            Ok(Outcome::Failed(ref msg)) if msg == "Cancelled"
        ));
        let conflict = resolve_outcome(
            Err(E::Cancelled),
            Err(E::Conflict("Cancelled".into())),
            false,
        );
        assert!(matches!(
            conflict,
            Ok(Outcome::Failed(ref msg)) if msg == "Cancelled; Cancelled"
        ));
    }
}
