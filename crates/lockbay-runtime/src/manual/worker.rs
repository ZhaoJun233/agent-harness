use super::{lifecycle::StartContext, *};
use crate::worktrees::Worktree;
use std::{
    path::Path,
    sync::{
        atomic::Ordering,
        mpsc::{Receiver, RecvTimeoutError},
    },
    time::{Duration, Instant},
};

pub(super) struct Job {
    pub hub: Terminals,
    pub id: SafeId,
    pub req: Start,
    pub ctx: StartContext,
    pub token: Uuid,
    pub stop: Arc<AtomicBool>,
}
impl Job {
    pub(super) fn perform(self, gate: Option<Receiver<bool>>) {
        let id = self.id.to_string();
        let mut created = None;
        let mut spawned = false;
        let result = crate::personal::with_caught_unwind(std::panic::AssertUnwindSafe(|| {
            self.execute(gate, &mut created, &mut spawned)
        }))
        .unwrap_or_else(|_| Err(std::io::Error::other("PTY worker failed").into()));
        let result = if !spawned && let Some(tree) = created {
            let _guard = self.hub.0.worktrees.blocking_lock();
            tree.remove().and(result)
        } else {
            result
        };
        let mut s = self.hub.state();
        if s.runs.get(&id).is_none_or(|r| r.token != self.token) {
            return;
        }
        s.clear_draft(&id);
        s.cancel(&id);
        if let Some(ch) = s.channels.get_mut(&id) {
            ch.dismiss_policy();
        }
        let (status, error) = match result {
            _ if self.stop.load(Ordering::Acquire) => ("STOPPED", None),
            Ok(Some(0)) => ("IDLE", None),
            Ok(Some(_)) => ("FAILED", None),
            Ok(None) => ("STOPPED", Some("Manual command start denied".into())),
            Err(e) => ("FAILED", Some(e.to_string())),
        };
        if let Some(slot) = s.slots.agents.iter_mut().find(|v| v.agent_id == id) {
            slot.status = status;
            slot.pid = None;
            slot.last_error = error;
            if !spawned {
                slot.worktree_id = None;
                slot.worktree_path = None;
            }
            (self.ctx.notify)(Notice::Slot(slot.clone()));
        }
        s.runs.remove(&id);
    }
    fn permitted(&self, gate: Option<Receiver<bool>>) -> bool {
        let Some(rx) = gate else {
            return !self.stop.load(Ordering::Acquire);
        };
        let start = Instant::now();
        while !self.stop.load(Ordering::Acquire) && start.elapsed() < Duration::from_secs(3600) {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(v) => return v,
                Err(RecvTimeoutError::Timeout) => (),
                Err(_) => break,
            }
        }
        false
    }
    fn execute(
        &self,
        gate: Option<Receiver<bool>>,
        created: &mut Option<Worktree>,
        spawned: &mut bool,
    ) -> Result<Option<i32>> {
        if !self.permitted(gate) {
            return Ok(None);
        }
        let id = self.id.to_string();
        let cwd = if self.req.use_worktree {
            let _guard = self.hub.0.worktrees.blocking_lock();
            if self.stop.load(Ordering::Acquire) {
                return Ok(None);
            }
            let (cwd, new) = Worktree::prepare_manual(&self.ctx.root, &self.id)?;
            *created = new;
            let mut s = self.hub.state();
            if !s.live(&id, self.token) {
                return Ok(None);
            }
            let mut slot = lifecycle::slot(&id, self.req.preset_id, "RUNNING");
            slot.worktree_id = Some(id.clone());
            slot.worktree_path = Some(cwd.display().to_string());
            s.slot(slot, &self.ctx.notify);
            cwd
        } else {
            self.ctx.root.clone()
        };
        let env = launch::Env {
            agent: id.clone(),
            ws: self.ctx.workspace_id.clone(),
            port: self.ctx.api_port,
            task: None,
        };
        let spec = launch::make(&self.req, &cwd, &env)?;
        if self.stop.load(Ordering::Acquire) {
            return Ok(None);
        }
        let mut pump = io::Pump {
            hub: &self.hub,
            id: &id,
            token: self.token,
            timeout: Duration::from_secs(900),
            verify: false,
            timed_out: false,
        };
        let code = pump.run(&spec, spawned)?;
        if code != 0 || self.stop.load(Ordering::Acquire) {
            return Ok(Some(code));
        }
        let Some(cmd) = self
            .req
            .verify_cmd
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            return Ok(Some(code));
        };
        if !self.verify_gate(&id, cmd, &cwd)? {
            return Ok(Some(126));
        }
        let spec = launch::verify(cmd, &cwd, &env)?;
        pump.timeout = Duration::from_secs(300);
        pump.verify = true;
        Ok(Some(pump.run(&spec, spawned)?))
    }
    fn verify_gate(&self, id: &str, cmd: &str, cwd: &Path) -> Result<bool> {
        let gate = {
            let mut s = self.hub.state();
            if !s.live(id, self.token) {
                return Ok(false);
            }
            let g = s.worker_gate(id, cmd, cwd)?;
            s.output(id, format!("\r\n[Lockbay] Running verify_cmd: {cmd}\r\n"));
            g
        };
        Ok(self.permitted(gate))
    }
}
