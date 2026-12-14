use super::{E, Pending, Result, State, Uuid};
use lockbay_store::audit::Outcome;
use std::sync::atomic::Ordering;

#[cfg(test)]
mod tests;

fn unavailable() -> E {
    E::Conflict("Audit unavailable; authorization not granted".into())
}

impl State {
    pub(super) fn decision(
        &self,
        pending: &Pending,
        approved: bool,
        similar: bool,
        cancelled: bool,
    ) -> Result<(bool, bool)> {
        let request = &pending.request;
        if approved && self.meter_blocked(&request.agent_id) {
            return Err(super::meter::paused());
        }
        let run = self.runs.get(&request.agent_id);
        let active = !self.draining && run.is_none_or(|run| !run.stop.load(Ordering::Acquire));
        let similar = approved
            && active
            && similar
            && run
                .and_then(|run| run.task.as_ref())
                .is_some_and(|task| request.task_id.as_ref() == Some(&task.attempt.task));
        let outcome = if cancelled {
            Outcome::Cancelled
        } else if !approved {
            Outcome::Denied
        } else if !active {
            Outcome::Inactive
        } else {
            Outcome::Approved { similar }
        };
        let recorded = self
            .audit
            .emit(pending.correlation, &request.action_type, outcome);
        if approved && active && !recorded {
            return Err(unavailable());
        }
        Ok((approved && active, similar))
    }

    pub(super) fn reuse(&self, id: &str, action: &str, outcome: Outcome) -> Result<bool> {
        let Some(run) = self.runs.get(id).filter(|run| run.task.is_some()) else {
            return Ok(false);
        };
        let Some(correlation) = run.allowed.get(action) else {
            return Ok(false);
        };
        if self.meter_blocked(id) {
            return Err(super::meter::paused());
        }
        if self.draining || run.stop.load(Ordering::Acquire) {
            return Err(E::Conflict("Workspace session is closing".into()));
        }
        if !self.audit.emit(*correlation, action, outcome) {
            return Err(unavailable());
        }
        Ok(true)
    }

    pub(super) fn stop_run(&self, run: &super::Run, outcome: Outcome) -> bool {
        if run.stop.swap(true, Ordering::AcqRel) {
            return false;
        }
        self.audit.emit(Uuid::new_v4(), "stop", outcome);
        true
    }
}
