use super::*;
use crate::worktrees::Worktree;
use lockbay_store::audit::Outcome;
use std::thread;

#[derive(Clone)]
pub struct StartContext {
    pub root: PathBuf,
    pub workspace_id: String,
    pub api_port: u16,
    pub notify: Notify,
}
pub(super) fn slot(id: &str, preset: Preset, status: &'static str) -> AgentSlot {
    AgentSlot {
        agent_id: id.into(),
        status,
        pid: None,
        current_task_id: None,
        preset_id: preset.name(),
        worktree_id: None,
        worktree_path: None,
        last_error: None,
    }
}

impl Terminals {
    pub fn forget_worktree(&self, id: &SafeId, notify: &Notify) {
        let id = id.to_string();
        let mut state = self.state();
        for slot in &mut state.slots.agents {
            if slot.worktree_id.as_ref() == Some(&id) {
                slot.worktree_id = None;
                slot.worktree_path = None;
                notify(Notice::Slot(slot.clone()));
            }
        }
    }
    pub(crate) fn ensure_worktree_idle(&self, id: &SafeId) -> Result<()> {
        let id = id.to_string();
        if self.state().runs.iter().any(|(name, r)| {
            let name = r.task.as_ref().map(|t| &t.attempt.task).unwrap_or(name);
            r.worktree
                && (name == &id
                    || cfg!(any(windows, target_os = "macos")) && name.eq_ignore_ascii_case(&id))
        }) {
            return Err(E::Conflict(format!(
                "Cannot operate on active worktree: {id}"
            )));
        }
        Ok(())
    }
    pub fn start(&self, id: &SafeId, req: Start, ctx: StartContext) -> Result<AgentSlot> {
        let name = id.to_string();
        if [req.custom_cmd.as_deref(), req.verify_cmd.as_deref()]
            .into_iter()
            .flatten()
            .any(|s| s.chars().count() > 32768)
        {
            return Err(E::Invalid("Command exceeds 32768 characters".into()));
        }
        let has = req
            .custom_cmd
            .as_ref()
            .is_some_and(|s| !s.trim().is_empty());
        if (req.preset_id == Preset::Custom) != has {
            return Err(E::Invalid(
                if has {
                    "body: Value error, custom_cmd is only allowed when preset_id is 'custom'"
                } else {
                    "body: Value error, custom_cmd is required when preset_id is 'custom'"
                }
                .into(),
            ));
        }
        let cwd = if req.use_worktree {
            Worktree::locate(&ctx.root, id)?.planned_path().into()
        } else {
            ctx.root.clone()
        };
        let mut s = self.state();
        if crate::kernel::shutdown_blocked() {
            return Err(E::Conflict("Daemon is shutting down".into()));
        }
        if self.is_closed() || s.slots.orchestrator_running || s.draining {
            return Err(E::Conflict(
                "Stop orchestrator before starting manual agents".into(),
            ));
        }
        if s.runs.keys().any(|k| {
            k == &name || cfg!(any(windows, target_os = "macos")) && k.eq_ignore_ascii_case(&name)
        }) {
            return Err(E::Conflict(format!(
                "Agent {name} already has an active or stopping session"
            )));
        }
        if crate::tasks::TaskBoard::new(&ctx.root, &s.slots)
            .list()?
            .iter()
            .any(|t| {
                t.task_id == name
                    || cfg!(any(windows, target_os = "macos"))
                        && t.task_id.eq_ignore_ascii_case(&name)
            })
        {
            return Err(E::Conflict(format!(
                "Agent ID collides with existing task: {name}"
            )));
        }
        if req
            .verify_cmd
            .as_deref()
            .is_some_and(lockbay_core::is_catastrophic_command)
            || req
                .custom_cmd
                .as_deref()
                .is_some_and(lockbay_core::is_catastrophic_command)
        {
            return Err(E::Forbidden(risk::BLOCKED.into()));
        }
        s.channel(&name)?.review = req
            .verify_cmd
            .as_deref()
            .filter(|cmd| !cmd.trim().is_empty())
            .map(|_| review::History::default());
        let run = Run::new(
            ctx.notify.clone(),
            cwd.clone(),
            req.use_worktree,
            req.preset_id == Preset::Shell,
        );
        let (token, stop, done) = (run.token, run.stop.clone(), run.done.clone());
        s.runs.insert(name.clone(), run);
        let gate = match req
            .custom_cmd
            .as_deref()
            .map(|cmd| s.worker_gate(&name, cmd, &cwd))
            .transpose()
        {
            Ok(g) => g.flatten(),
            Err(e) => {
                s.runs.remove(&name);
                return Err(e);
            }
        };
        let first = slot(
            &name,
            req.preset_id,
            if gate.is_some() {
                "WAITING_APPROVAL"
            } else {
                "RUNNING"
            },
        );
        s.slot(first.clone(), &ctx.notify);
        let job = worker::Job {
            hub: self.clone(),
            id: id.clone(),
            req,
            ctx,
            token,
            stop,
        };
        let spawned = thread::Builder::new()
            .name("lockbay-pty".into())
            .spawn(move || {
                let _completion = OnExit(done);
                job.perform(gate);
            });
        if let Err(e) = spawned {
            s.cancel(&name);
            s.runs.remove(&name);
            let mut failed = first;
            failed.status = "FAILED";
            failed.last_error = Some(e.to_string());
            if let Some(v) = s.slots.agents.iter_mut().find(|v| v.agent_id == name) {
                *v = failed;
            }
            return Err(e.into());
        }
        Ok(first)
    }
    pub fn kill(&self, id: &SafeId, notify: Notify) -> Result<Killed> {
        let name = id.to_string();
        let (done, automated) = {
            let mut s = self.state();
            let done = s.runs.get(&name).map(|r| {
                s.stop_run(r, Outcome::Kill);
                r.done.clone()
            });
            s.cancel(&name);
            (done, s.pool.as_ref().is_some_and(|p| p.ids.contains(&name)))
        };
        let killed = done.is_some();
        if let Some(d) = done {
            wait(&d);
        }
        let mut s = self.state();
        if !automated
            && !s.runs.contains_key(&name)
            && s.slots.agents.iter().any(|s| s.agent_id == name)
        {
            s.slot(slot(&name, Preset::Shell, "STOPPED"), &notify);
        }
        Ok(Killed {
            agent_id: name,
            killed,
        })
    }
    pub(super) fn stop_all(&self) {
        let all = {
            let mut s = self.state();
            let ids: Vec<_> = s.runs.keys().cloned().collect();
            for id in ids {
                s.cancel(&id);
            }
            while !s.pending.is_empty() {
                s.cancel_pending(0);
            }
            s.runs
                .values()
                .map(|r| {
                    s.stop_run(r, Outcome::Drain);
                    r.done.clone()
                })
                .collect::<Vec<_>>()
        };
        for d in all {
            wait(&d);
        }
    }
}
pub(super) struct OnExit(pub(super) Completion);
impl Drop for OnExit {
    fn drop(&mut self) {
        *self.0.0.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.0.1.notify_all();
    }
}
fn wait(done: &Completion) {
    let guard = done.0.lock().unwrap_or_else(|e| e.into_inner());
    drop(
        done.1
            .wait_while(guard, |v| !*v)
            .unwrap_or_else(|e| e.into_inner()),
    );
}
