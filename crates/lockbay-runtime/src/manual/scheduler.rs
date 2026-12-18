use super::{lifecycle::slot, scheduled_task::Execution, *};
use crate::tasks::execution::Queue;
use std::{
    sync::{Condvar, Mutex, atomic::Ordering},
    thread::{self, JoinHandle},
    time::Duration,
};

struct StopGate {
    flag: Arc<AtomicBool>,
    lock: Mutex<bool>,
    cv: Condvar,
}
impl StopGate {
    fn new(flag: Arc<AtomicBool>) -> Self {
        Self {
            flag,
            lock: Mutex::new(false),
            cv: Condvar::new(),
        }
    }
    fn trigger(&self) {
        self.flag.store(true, Ordering::Release);
        let mut stopped = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        *stopped = true;
        self.cv.notify_all();
    }
    fn wait_timeout(&self, duration: Duration) {
        let stopped = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self
            .cv
            .wait_timeout_while(stopped, duration, |s| !*s)
            .unwrap_or_else(|e| e.into_inner());
    }
}

pub(super) struct Pool {
    pub ids: Vec<String>,
    stop: Arc<StopGate>,
    workers: Vec<JoinHandle<()>>,
}
pub(super) struct Worker {
    pub hub: Terminals,
    pub agent: String,
    pub config: Arc<ScheduleConfig>,
    pub ctx: StartContext,
    pub queue: Arc<Queue>,
    pub stopping: Arc<AtomicBool>,
    gate: Arc<StopGate>,
}
impl Worker {
    fn run(self) {
        let mut skip = Vec::new();
        let mut streak = 0u32;
        while !self.stopping.load(Ordering::Acquire) {
            match self.claim(&skip) {
                Ok(Some(job)) => {
                    let id = job.task.task_id.clone();
                    if job.perform() {
                        streak = streak.saturating_add(1);
                        skip.push(id);
                    } else {
                        streak = 0;
                        skip.clear();
                    }
                    continue;
                }
                Ok(None) => (),
                Err(e) => {
                    let mut v = slot(&self.agent, self.config.preset_id, "FAILED");
                    v.last_error = Some(e.to_string());
                    self.hub.state().slot(v, &self.ctx.notify);
                }
            }
            let ms = if skip.is_empty() {
                350
            } else {
                250 * 2u64.pow(streak.min(3))
            };
            skip.clear();
            streak = 0;
            self.gate.wait_timeout(Duration::from_millis(ms));
        }
    }
    fn claim(&self, skip: &[String]) -> Result<Option<Execution<'_>>> {
        // Pending tasks can be deleted. Do not claim one during its teardown.
        let Ok(_trees) = self.hub.0.worktrees.try_lock() else {
            return Ok(None);
        };
        self.hub.with_board(|| {
            let mut s = self.hub.state();
            if self.stopping.load(Ordering::Acquire)
                || s.draining
                || self.hub.is_closed()
                || crate::kernel::shutdown_blocked()
            {
                return Ok(None);
            }
            let Some(task) = self.queue.claim(&self.agent, skip)? else {
                return Ok(None);
            };
            s.cancel(&self.agent);
            let owner = scope::TaskOwner {
                queue: self.queue.clone(),
                attempt: lockbay_store::Attempt {
                    task: task.task_id.clone(),
                    agent: self.agent.clone(),
                    number: task.attempt_count,
                },
            };
            let mut run = Run::new(self.ctx.notify.clone(), self.ctx.root.clone(), true, false);
            run.task = Some(owner.clone());
            let job = Execution {
                worker: self,
                task,
                owner,
                token: run.token,
                stop: run.stop.clone(),
                done: run.done.clone(),
            };
            s.runs.insert(self.agent.clone(), run);
            Ok(Some(job))
        })
    }
}
impl Terminals {
    /// Acquire before the registry and board. A queued file operation must not
    /// prevent task reads or gateway renewals while a worker is snapshotting.
    pub async fn lock_worktrees(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.0.worktrees.clone().lock_owned().await
    }
    pub fn with_board<T>(&self, f: impl FnOnce() -> T) -> T {
        let _guard = self.0.board.lock().unwrap_or_else(|e| e.into_inner());
        f()
    }
    pub(crate) fn busy(&self) -> bool {
        let s = self.state();
        s.draining || s.pool.is_some() || !s.runs.is_empty() || self.0.worktrees.try_lock().is_err()
    }
    pub fn schedule(&self, config: ScheduleConfig, ctx: StartContext) -> Result<ScheduleState> {
        config.validate()?;
        let mut s = self.state();
        if crate::kernel::shutdown_blocked() {
            return Err(E::Conflict("Daemon is shutting down".into()));
        }
        if self.is_closed() || s.draining || s.pool.is_some() || !s.runs.is_empty() {
            return Err(E::Conflict(
                "Workspace closing or active session running".into(),
            ));
        }
        let queue = Arc::new(Queue::open(&ctx.root)?);
        let stopping = Arc::new(AtomicBool::new(false));
        let gate = Arc::new(StopGate::new(stopping.clone()));
        let config = Arc::new(config);
        for id in &config.agent_ids {
            s.channel(id)?;
        }
        let mut workers: Vec<JoinHandle<()>> = Vec::new();
        for id in &config.agent_ids {
            let worker = Worker {
                hub: self.clone(),
                agent: id.clone(),
                config: config.clone(),
                ctx: ctx.clone(),
                queue: queue.clone(),
                stopping: stopping.clone(),
                gate: gate.clone(),
            };
            match thread::Builder::new()
                .name(format!("lockbay-worker-{id}"))
                .spawn(move || worker.run())
            {
                Ok(h) => workers.push(h),
                Err(e) => {
                    gate.trigger();
                    drop(s);
                    for h in workers {
                        let _ = h.join();
                    }
                    return Err(e.into());
                }
            }
        }
        for id in &config.agent_ids {
            if !s.slots.agents.iter().any(|v| &v.agent_id == id) {
                s.slot(slot(id, Preset::Shell, "IDLE"), &ctx.notify);
            }
        }
        s.slots.orchestrator_running = true;
        s.slots.auto_fix_enabled = config.auto_fix;
        s.pool = Some(Pool {
            ids: config.agent_ids.clone(),
            stop: gate,
            workers,
        });
        Ok(ScheduleState {
            orchestrator_running: true,
            auto_fix_enabled: config.auto_fix,
            active_agent_ids: config.agent_ids.clone(),
        })
    }
    pub fn stop_schedule(&self, notify: Notify) -> ScheduleState {
        self.drain_pool(Some(notify))
    }
    pub(super) fn drain_pool(&self, notify: Option<Notify>) -> ScheduleState {
        let pool = {
            let mut s = self.state();
            s.draining = true;
            s.slots.orchestrator_running = false;
            let p = s.pool.take();
            if let Some(p) = &p {
                p.stop.trigger();
            }
            p
        };
        self.stop_all();
        if let Some(p) = pool {
            for h in p.workers {
                let _ = h.join();
            }
        }
        let mut s = self.state();
        s.draining = false;
        if let Some(n) = notify {
            for v in s.slots.clone().reset() {
                s.slot(v, &n);
            }
        }
        ScheduleState {
            orchestrator_running: false,
            auto_fix_enabled: s.slots.auto_fix_enabled,
            active_agent_ids: vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn stop_gate_ignores_stale_unpark_token() {
        let gate = StopGate::new(Arc::new(AtomicBool::new(false)));
        thread::current().unpark();
        let started = Instant::now();
        gate.wait_timeout(Duration::from_millis(60));
        let elapsed = started.elapsed();
        // Clean up the unpark token left on the test runner thread.
        thread::park_timeout(Duration::ZERO);
        assert!(
            elapsed >= Duration::from_millis(40),
            "wait_timeout returned early despite condvar backoff: {elapsed:?}"
        );
    }

    #[test]
    fn stop_gate_wakes_immediately_on_trigger() {
        let flag = Arc::new(AtomicBool::new(false));
        let gate = Arc::new(StopGate::new(flag.clone()));
        let notifier = gate.clone();
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            notifier.trigger();
        });
        let started = Instant::now();
        gate.wait_timeout(Duration::from_secs(5));
        let elapsed = started.elapsed();
        let _ = handle.join();
        assert!(flag.load(Ordering::Acquire));
        assert!(
            elapsed < Duration::from_secs(1),
            "wait_timeout did not wake promptly on trigger: {elapsed:?}"
        );

        let started_after = Instant::now();
        gate.wait_timeout(Duration::from_secs(5));
        assert!(started_after.elapsed() < Duration::from_millis(100));
    }
}
