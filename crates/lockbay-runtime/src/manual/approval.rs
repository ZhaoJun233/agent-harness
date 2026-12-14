use super::*;
use lockbay_store::audit::Outcome;
use std::{
    sync::mpsc::{self, Receiver},
    time::Instant,
};
pub(super) struct Question {
    pub action: &'static str,
    pub reason: String,
    pub command: String,
    pub cwd: PathBuf,
}

impl State {
    pub(super) fn ask(&mut self, id: &str, q: Question, reply: Answer) -> Result<()> {
        let notify = self
            .runs
            .get(id)
            .ok_or_else(|| E::Conflict("Terminal stopped".into()))?
            .notify
            .clone();
        self.register(id, q, reply, notify)?;
        Ok(())
    }
    pub(super) fn register(
        &mut self,
        id: &str,
        q: Question,
        reply: Answer,
        notify: Notify,
    ) -> Result<String> {
        if self.pending.len() >= 256 {
            return Err(E::Conflict("Approval limit reached".into()));
        }
        let task = self.runs.get(id).and_then(|r| r.task.as_ref());
        let waiting = self
            .slots
            .agents
            .iter()
            .any(|s| s.agent_id == id && s.status == "RUNNING")
            && !self.pending.iter().any(|p| p.request.agent_id == id);
        let updated = task
            .filter(|_| waiting)
            .map(|t| t.queue.advance(&t.attempt, lockbay_store::Step::Wait))
            .transpose()?;
        let req = Approval {
            request_id: Uuid::new_v4().simple().to_string()[..12].into(),
            agent_id: id.into(),
            task_id: task.map(|t| t.attempt.task.clone()),
            action_type: q.action.into(),
            reason: q.reason,
            command: q.command,
            cwd: q.cwd.display().to_string(),
            approved: None,
            allow_task_similar: false,
            created_at: Utc::now().to_rfc3339(),
        };
        if matches!(reply, Answer::Input { .. }) {
            self.shell_policy(
                id,
                format!(
                    "\r\n[Policy PAUSED] Awaiting approval ({}): {}\r\n",
                    req.request_id, req.reason
                ),
            );
        }
        let correlation = Uuid::new_v4();
        self.audit.emit(correlation, q.action, Outcome::Requested);
        if let Some(clock) = self.budget_clock(id) {
            clock.tick(Instant::now(), false);
        }
        self.pending.push(Pending {
            correlation,
            request: req.clone(),
            notify: notify.clone(),
            reply,
            when: Instant::now(),
        });
        let key = req.request_id.clone();
        notify(Notice::Required(req));
        if waiting {
            self.status(id, "WAITING_APPROVAL");
        }
        if let Some(row) = updated {
            notify(Notice::Task(Box::new(row)));
        }
        Ok(key)
    }
    pub(super) fn cancel(&mut self, id: &str) {
        while let Some(i) = self.pending.iter().position(|p| p.request.agent_id == id) {
            self.cancel_pending(i);
        }
    }
    pub(super) fn cancel_pending(&mut self, index: usize) {
        let _ = self.resolve(index, false, false, true);
    }
    fn resolve(
        &mut self,
        index: usize,
        approved: bool,
        similar: bool,
        cancelled: bool,
    ) -> Result<Approval> {
        let (approved, similar) =
            self.decision(&self.pending[index], approved, similar, cancelled)?;
        let p = self.pending.remove(index);
        let mut req = p.request;
        let id = req.agent_id.clone();
        let resolved = !self.pending.iter().any(|p| p.request.agent_id == id);
        if resolved
            && let Some(run) = self.runs.get_mut(&id)
            && run.hook_open
            && let Some(clock) = &mut run.budget
        {
            clock.tick(Instant::now(), true);
        }
        let last = resolved
            && self
                .slots
                .agents
                .iter()
                .any(|v| v.agent_id == id && v.status == "WAITING_APPROVAL");
        let task = self.runs.get(&id).and_then(|r| r.task.as_ref());
        let updated = task
            .filter(|_| last)
            .map(|t| t.queue.advance(&t.attempt, lockbay_store::Step::Resume))
            .transpose();
        if approved && updated.is_err() {
            self.audit
                .emit(p.correlation, &req.action_type, Outcome::Inactive);
        }
        let approved = approved && updated.is_ok();
        req.approved = Some(approved);
        if approved
            && similar
            && let Some(run) = self.runs.get_mut(&id)
        {
            run.allowed.insert(req.action_type.clone(), p.correlation);
            req.allow_task_similar = true;
        }
        (p.notify)(Notice::Resolved(req.clone()));
        // A scheduled task also owns its slot between the main and verify processes.
        let task_resumed = matches!(updated, Ok(Some(_)));
        if last && (task_resumed || self.runs.get(&id).is_some_and(|r| r.writer.is_some())) {
            self.status(&id, "RUNNING");
        }
        if let Some(row) = updated? {
            (p.notify)(Notice::Task(Box::new(row)));
        }
        match p.reply {
            Answer::Hook(ch) => {
                let _ = ch.send(approved);
            }
            Answer::Worker(ch) => {
                let _ = ch.send(approved);
            }
            Answer::Input { line, rest } => {
                if approved {
                    if matches!(
                        req.action_type.as_str(),
                        "shell_context" | "unparseable_command" | "shell_execution"
                    ) && let Some(run) = self.runs.get_mut(&id)
                    {
                        run.context_changed = true;
                    }
                    self.shell_policy(&id, "\r\n[Policy APPROVED] Executing command.\r\n".into());
                    self.write(&id, format!("{line}\r"))?;
                    self.lines(&id, rest)?;
                    self.draw_draft(&id);
                } else {
                    if let Some(run) = self.runs.get_mut(&id) {
                        run.editor = TerminalLine::default();
                    }
                    self.shell_policy(&id, "\r\n[Policy DENIED] Command cancelled.\r\n".into());
                }
            }
        }
        Ok(req)
    }
    pub(super) fn worker_gate(
        &mut self,
        id: &str,
        command: &str,
        cwd: &std::path::Path,
    ) -> Result<Option<Receiver<bool>>> {
        match risk::evaluate(command, cwd, cwd) {
            risk::Risk::Safe => Ok(None),
            risk::Risk::Blocked => Err(E::Forbidden(risk::BLOCKED.into())),
            risk::Risk::Ask(action, reason) => {
                if self.reuse(id, action, Outcome::WorkerReuse)? {
                    return Ok(None);
                }
                let (tx, rx) = mpsc::channel();
                self.ask(
                    id,
                    Question {
                        action,
                        reason,
                        command: command.into(),
                        cwd: cwd.into(),
                    },
                    Answer::Worker(tx),
                )?;
                Ok(Some(rx))
            }
        }
    }
}
impl Terminals {
    pub fn decide(&self, id: &SafeId, decision: Decision) -> Result<Approval> {
        let mut s = self.state();
        let i = s
            .pending
            .iter()
            .position(|p| p.request.request_id == id.to_string())
            .ok_or_else(|| E::Missing(format!("Approval request not found: {id}")))?;
        s.resolve(i, decision.approved, decision.allow_task_similar, false)
    }
}
