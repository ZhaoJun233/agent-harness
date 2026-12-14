use super::{Result, ScheduleConfig, State, scheduled_task::Execution, scope::TaskOwner};
use lockbay_store::ExecutionTime;
use std::time::{Duration, Instant};

pub(super) const EXHAUSTED: &str = "Task budget exhausted";
const CHECKPOINT: Duration = Duration::from_millis(250);

pub(super) struct Clock {
    pub(super) meter: Option<super::meter::Gate>,
    used: ExecutionTime,
    sampled: Duration,
    limits: ExecutionTime,
    verifying: bool,
    since: Option<Instant>,
}

impl Clock {
    fn new(used: ExecutionTime, config: &ScheduleConfig) -> Self {
        Self {
            meter: None,
            used,
            sampled: used.total,
            limits: ExecutionTime {
                total: Duration::from_secs_f64(config.task_timeout_sec),
                verification: Duration::from_secs_f64(config.verify_timeout_sec),
            },
            verifying: false,
            since: None,
        }
    }

    pub(super) fn tick(&mut self, now: Instant, running: bool) {
        if let Some(last) = self.since {
            let elapsed = now.saturating_duration_since(last);
            self.used.total = self.used.total.saturating_add(elapsed);
            if self.verifying {
                self.used.verification = self.used.verification.saturating_add(elapsed);
            }
        }
        self.since = running.then_some(now);
    }

    pub(super) fn exhausted(&self) -> bool {
        self.used.total >= self.limits.total
            || self.used.verification >= self.limits.verification
            || self
                .meter
                .as_ref()
                .is_some_and(|gate| gate.usage.exhausted())
    }

    fn snapshot(&mut self) -> Option<ExecutionTime> {
        let elapsed = self.used.total.saturating_sub(self.sampled);
        if elapsed.is_zero() || (self.since.is_some() && elapsed < CHECKPOINT) {
            return None;
        }
        self.sampled = self.used.total;
        Some(self.used)
    }
}

impl State {
    pub(super) fn budget_snapshot(&mut self, id: &str) -> Option<(TaskOwner, ExecutionTime)> {
        let run = self.runs.get_mut(id)?;
        let used = run.budget.as_mut()?.snapshot()?;
        Some((run.task.clone()?, used))
    }

    pub(super) fn budget_clock(&mut self, id: &str) -> Option<&mut Clock> {
        self.runs.get_mut(id)?.budget.as_mut()
    }

    pub(super) fn end_process(&mut self, id: &str, now: Instant) {
        if let Some(run) = self.runs.get_mut(id)
            && let Some(clock) = &mut run.budget
        {
            run.hook_open = false;
            clock.tick(now, false);
        }
    }

    pub(super) fn begin_process(&mut self, id: &str, verify: bool) {
        if let Some(run) = self.runs.get_mut(id) {
            run.hook_open = true;
            if let Some(clock) = &mut run.budget {
                clock.verifying = verify;
                clock.tick(Instant::now(), true);
            }
        }
    }

    pub(super) fn poll_budget(&mut self, id: &str, now: Instant) -> bool {
        self.warn_meter(id, now);
        let Some(run) = self.runs.get_mut(id) else {
            return false;
        };
        let Some(clock) = &mut run.budget else {
            return false;
        };
        clock.tick(now, clock.since.is_some());
        if !clock.exhausted() {
            return false;
        }
        clock.tick(now, false);
        run.hook_open = false;
        if !self.stop_run(&self.runs[id], lockbay_store::audit::Outcome::Kill) {
            return false;
        }
        self.output(id, format!("\r\n[Lockbay] {EXHAUSTED}, terminating.\r\n"));
        true
    }
}

impl Execution<'_> {
    pub(super) fn load_budget(&self) -> Result<bool> {
        let used = self.owner.queue.execution_time(&self.owner.attempt)?;
        let mut clock = Clock::new(used, &self.worker.config);
        let mut state = self.worker.hub.state();
        self.checkpoint()?;
        let usage = self.owner.queue.usage(&self.task.task_id)?;
        clock.meter = Some(super::meter::Gate::new(usage, self));
        let exhausted = clock.exhausted();
        let run = state
            .runs
            .get_mut(&self.worker.agent)
            .filter(|run| run.token == self.token)
            .ok_or_else(|| super::E::Conflict("Cancelled".into()))?;
        run.budget = Some(clock);
        Ok(exhausted)
    }

    pub(super) fn save_budget(&self) -> Result<()> {
        let used = self
            .worker
            .hub
            .state()
            .runs
            .get(&self.worker.agent)
            .filter(|run| run.token == self.token)
            .and_then(|run| run.budget.as_ref().map(|clock| clock.used));
        if let Some(used) = used {
            self.owner
                .queue
                .save_execution_time(&self.owner.attempt, used)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manual::{Run, Terminals};
    use std::sync::{Arc, Barrier, atomic::Ordering};

    #[test]
    fn checkpoint_boundary_and_pause_flush_only_new_execution_time() {
        let start = Instant::now();
        let mut clock = Clock::new(ExecutionTime::default(), &ScheduleConfig::default());
        clock.tick(start, true);
        clock.tick(start + CHECKPOINT - Duration::from_nanos(1), true);
        assert_eq!(clock.snapshot(), None);
        clock.tick(start + CHECKPOINT, true);
        let mut saved = ExecutionTime {
            total: CHECKPOINT,
            ..Default::default()
        };
        assert_eq!(clock.snapshot(), Some(saved));
        clock.verifying = true;
        let tail = Duration::from_millis(7);
        clock.tick(start + CHECKPOINT + tail, false);
        saved.total += tail;
        saved.verification += tail;
        assert_eq!(clock.snapshot(), Some(saved));
        clock.tick(start + Duration::from_secs(100), false);
        assert_eq!(clock.snapshot(), None);
        let mut retry = Clock::new(saved, &ScheduleConfig::default());
        retry.tick(start, true);
        assert_eq!(retry.snapshot(), None);
        retry.tick(start + CHECKPOINT, true);
        saved.total += CHECKPOINT;
        assert_eq!(retry.snapshot(), Some(saved));
    }

    #[test]
    fn exact_boundary_pause_and_verification_carry() {
        let config = ScheduleConfig {
            task_timeout_sec: 10.,
            verify_timeout_sec: 2.,
            ..Default::default()
        };
        let start = Instant::now();
        let mut clock = Clock::new(ExecutionTime::default(), &config);
        clock.tick(start, true);
        clock.tick(start + Duration::from_secs(3), false);
        clock.tick(start + Duration::from_secs(23), true);
        clock.verifying = true;
        clock.tick(start + Duration::from_secs(24), false);
        assert_eq!(clock.used.total, Duration::from_secs(4));
        let mut retry = Clock::new(clock.used, &config);
        retry.verifying = true;
        retry.tick(start, true);
        retry.tick(start + Duration::from_nanos(999_999_999), true);
        assert!(!retry.exhausted());
        retry.tick(start + Duration::from_secs(1), false);
        assert!(retry.exhausted());
        assert_eq!(retry.used.total, Duration::from_secs(5));
    }

    #[test]
    fn concurrent_boundary_dispatches_once() {
        let hub = Terminals::default();
        let mut run = Run::new(Arc::new(|_| {}), Default::default(), true, false);
        let start = Instant::now();
        let mut clock = Clock::new(ExecutionTime::default(), &ScheduleConfig::default());
        clock.tick(start, true);
        run.budget = Some(clock);
        hub.state().runs.insert("agent".into(), run);
        let end = start + Duration::from_secs(900);
        assert!(
            !hub.state()
                .poll_budget("agent", end - Duration::from_nanos(1))
        );
        let barrier = Barrier::new(8);
        let dispatched = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    barrier.wait();
                    if hub.state().poll_budget("agent", end) {
                        dispatched.fetch_add(1, Ordering::Relaxed);
                    }
                });
            }
        });
        assert_eq!(dispatched.into_inner(), 1);
    }
}
