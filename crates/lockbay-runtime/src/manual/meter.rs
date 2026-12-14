use super::{E, Result, Size, State, io::Pump, scheduled_task::Execution};
use crate::tasks::usage::Usage;
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    thread,
    time::{Duration, Instant},
};

const LEASE: Duration = Duration::from_secs(5);
const WARNING: &str = "Trusted usage unavailable; new calls paused";

impl super::Terminals {
    pub fn invalidate_heartbeats(&self) {
        for run in self.state().runs.values_mut() {
            if let Some(gate) = run.budget.as_mut().and_then(|clock| clock.meter.as_mut()) {
                gate.until = None;
            }
        }
    }
}

pub(super) fn paused() -> E {
    E::Conflict(WARNING.into())
}

pub(super) struct Gate {
    pub usage: Usage,
    runner: String,
    until: Option<Instant>,
    admitted: Option<Instant>,
    warned: bool,
}

impl Gate {
    pub(super) fn new(usage: Usage, execution: &Execution<'_>) -> Self {
        let config = &execution.worker.config;
        let mut hash = Sha256::new();
        for value in [
            config.preset_id.name(),
            config.custom_cmd.as_deref().unwrap_or_default(),
            execution.task.verify_cmd.as_deref().unwrap_or_default(),
        ] {
            hash.update((value.len() as u64).to_be_bytes());
            hash.update(value.as_bytes());
        }
        Self {
            usage,
            runner: format!("{:x}", hash.finalize()),
            until: None,
            admitted: None,
            warned: false,
        }
    }

    pub(super) fn heartbeat(
        &mut self,
        runner: &str,
        tokens: bool,
        currency: Option<&str>,
    ) -> Result<()> {
        let limits = &self.usage.limits;
        if runner != self.runner
            || (limits.tokens.is_some() && !tokens)
            || limits
                .cost
                .as_ref()
                .is_some_and(|cost| Some(cost.currency.as_str()) != currency)
        {
            self.until = None;
            return Err(paused());
        }
        self.until = Some(Instant::now() + LEASE);
        Ok(())
    }

    pub(super) fn update(&mut self, usage: Usage, admitted: bool) {
        if admitted {
            self.admitted = Some(Instant::now());
        } else if self.usage != usage {
            self.admitted = None;
        }
        self.usage = usage;
    }

    pub(super) fn online(&self, now: Instant) -> bool {
        self.until.is_some_and(|end| now < end)
    }

    pub(super) fn blocked(&self, now: Instant) -> bool {
        self.usage.exhausted()
            || self.usage.pending()
            || (self.usage.limits.enabled() && !self.online(now))
    }

    fn warn(&mut self, now: Instant) -> bool {
        let missing = self.usage.limits.enabled()
            && !self.usage.exhausted()
            && (!self.online(now)
                || (self.usage.pending()
                    && self
                        .admitted
                        .is_none_or(|start| now.saturating_duration_since(start) >= LEASE)));
        let notify = missing && !self.warned;
        self.warned = missing;
        notify
    }
}

impl State {
    pub(super) fn meter_blocked(&self, id: &str) -> bool {
        self.runs
            .get(id)
            .and_then(|run| run.budget.as_ref()?.meter.as_ref())
            .is_some_and(|gate| gate.blocked(Instant::now()))
    }

    pub(super) fn warn_meter(&mut self, id: &str, now: Instant) {
        if self
            .budget_clock(id)
            .and_then(|clock| clock.meter.as_mut())
            .is_some_and(|gate| gate.warn(now))
        {
            tracing::warn!(
                agent_id = %crate::personal::sanitize_log_field(id),
                "trusted usage unavailable; new calls paused"
            );
            let _ = writeln!(std::io::stderr(), "lockbay: {WARNING}");
            self.output(id, format!("\r\n[Lockbay] {WARNING}\r\n"));
        }
    }
}

impl Execution<'_> {
    pub(super) fn wait_meter(&self) -> Result<()> {
        loop {
            self.checkpoint()?;
            let mut state = self.worker.hub.state();
            let id = &self.worker.agent;
            if !state.meter_blocked(id) {
                return self.checkpoint();
            }
            state.warn_meter(id, Instant::now());
            drop(state);
            thread::park_timeout(Duration::from_millis(50));
        }
    }
}

impl Pump<'_> {
    pub(super) fn begin_metered(&self) -> Option<Size> {
        loop {
            let mut state = self.hub.state();
            if !state.live(self.id, self.token) {
                return None;
            }
            if !state.meter_blocked(self.id) {
                state.begin_process(self.id, self.verify);
                return Some(
                    state
                        .channels
                        .get(self.id)
                        .map_or(Size::default(), |channel| channel.size),
                );
            }
            state.warn_meter(self.id, Instant::now());
            drop(state);
            thread::park_timeout(Duration::from_millis(50));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tasks::usage::{Charge, Limits};

    #[test]
    fn exact_channel_expiry_and_warning_rearm() -> Result<()> {
        let now = Instant::now();
        let mut gate = Gate {
            usage: Usage {
                limits: Limits {
                    tokens: Some(10),
                    cost: Some(Charge {
                        currency: "EUR".into(),
                        minor: 5,
                    }),
                },
                tokens: None,
                costs: Default::default(),
                requests: 0,
                missing_tokens: 0,
                missing_cost: 0,
            },
            runner: "trusted".into(),
            until: None,
            admitted: None,
            warned: false,
        };
        assert!(gate.warn(now) && !gate.warn(now));
        assert!(gate.heartbeat("other", true, Some("EUR")).is_err());
        assert!(gate.heartbeat("trusted", false, Some("EUR")).is_err());
        assert!(gate.heartbeat("trusted", true, Some("USD")).is_err());
        gate.heartbeat("trusted", true, Some("EUR"))?;
        let expiry = gate.until.ok_or_else(paused)?;
        assert!(!gate.blocked(expiry - Duration::from_nanos(1)) && !gate.warn(now));
        assert!(gate.blocked(expiry) && gate.warn(expiry));
        gate.usage.limits = Limits::default();
        assert!(!gate.blocked(expiry) && !gate.warn(expiry));
        Ok(())
    }
}
