use super::{E, Notice, Notify, Result, State, Terminals, meter::paused};
use crate::tasks::{
    map_board_err,
    usage::{self, Charge, Usage},
};
use lockbay_store::Blackboard;
use serde::{Deserialize, Serialize};
use std::{path::Path, time::Instant};

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "snake_case", deny_unknown_fields)]
pub enum MeterEvent {
    Heartbeat {
        attempt: i64,
        runner_sha256: String,
        tokens: bool,
        currency: Option<String>,
    },
    Begin {
        attempt: i64,
        request_id: String,
    },
    Settle {
        request_id: String,
        tokens: Option<i64>,
        cost: Option<Charge>,
    },
}

#[derive(Serialize)]
pub struct MeterStatus {
    #[serde(flatten)]
    usage: Usage,
    online: bool,
    paused: bool,
    exhausted: bool,
}

impl State {
    fn gateway(&mut self, id: &str, attempt: i64) -> Result<&mut super::Run> {
        self.runs
            .get_mut(id)
            .filter(|run| {
                !self.draining
                    && !run.stop.load(std::sync::atomic::Ordering::Acquire)
                    && run
                        .task
                        .as_ref()
                        .is_some_and(|task| task.attempt.number == attempt)
            })
            .ok_or_else(paused)
    }

    fn ingest(
        &mut self,
        board: &mut Blackboard,
        task: &str,
        agent: Option<&str>,
        event: MeterEvent,
    ) -> Result<Usage> {
        let admitted = matches!(event, MeterEvent::Begin { .. });
        let usage = match event {
            MeterEvent::Heartbeat {
                attempt,
                runner_sha256,
                tokens,
                currency,
            } => {
                let id = agent.ok_or_else(paused)?;
                let run = self.gateway(id, attempt)?;
                let gate = run
                    .budget
                    .as_mut()
                    .and_then(|clock| clock.meter.as_mut())
                    .ok_or_else(paused)?;
                gate.heartbeat(&runner_sha256, tokens, currency.as_deref())?;
                return Ok(gate.usage.clone());
            }
            MeterEvent::Begin {
                attempt,
                request_id,
            } => {
                let id = agent.ok_or_else(paused)?;
                if self
                    .pending
                    .iter()
                    .any(|pending| pending.request.agent_id == id)
                    || self.meter_blocked(id)
                {
                    return Err(paused());
                }
                let run = self.gateway(id, attempt)?;
                if !run.hook_open
                    || !run
                        .budget
                        .as_ref()
                        .and_then(|clock| clock.meter.as_ref())
                        .is_some_and(|gate| gate.online(Instant::now()))
                {
                    return Err(paused());
                }
                let owner = &run.task.as_ref().ok_or_else(paused)?.attempt;
                board.admit(owner, &request_id).map_err(map_board_err)?
            }
            MeterEvent::Settle {
                request_id,
                tokens,
                cost,
            } => board
                .settle(task, &request_id, tokens, cost)
                .map_err(map_board_err)?,
        };
        if let Some(id) = agent
            && let Some(gate) = self.budget_clock(id).and_then(|clock| clock.meter.as_mut())
        {
            gate.update(usage.clone(), admitted);
        }
        Ok(usage)
    }
}

impl Terminals {
    pub(crate) fn online_tasks(&self) -> std::collections::HashSet<String> {
        let now = Instant::now();
        self.state()
            .runs
            .values()
            .filter_map(|run| {
                let task = &run.task.as_ref()?.attempt.task;
                run.budget
                    .as_ref()?
                    .meter
                    .as_ref()?
                    .online(now)
                    .then(|| task.clone())
            })
            .collect()
    }
    pub fn metering(
        &self,
        root: &Path,
        task: &str,
        event: Option<MeterEvent>,
        notify: Notify,
    ) -> Result<MeterStatus> {
        let settlement = matches!(event, Some(MeterEvent::Settle { .. }));
        let mut state = self.state();
        let owner = state.runs.iter().find_map(|(id, run)| {
            run.task
                .as_ref()
                .filter(|owner| owner.attempt.task == task)
                .map(|owner| (id.clone(), owner.queue.clone()))
        });
        let agent = owner.as_ref().map(|(id, _)| id.as_str());
        let process = |board: &mut Blackboard| -> Result<MeterStatus> {
            let previously_exhausted = if settlement && agent.is_none() {
                board.usage(task).map_err(map_board_err)?.exhausted()
            } else {
                false
            };
            let usage = match event {
                None => board.usage(task).map_err(map_board_err)?,
                Some(event) => {
                    let result = state.ingest(board, task, agent, event);
                    if let Some(id) = agent {
                        state.warn_meter(id, Instant::now());
                    }
                    let usage = result?;
                    if agent.is_none() && usage.exhausted() && !previously_exhausted {
                        let row = board
                            .get(task)
                            .map_err(map_board_err)?
                            .ok_or_else(|| E::Missing("Task not found".into()))?;
                        notify(Notice::Task(Box::new(row.into())));
                    }
                    usage
                }
            };
            let online = agent
                .and_then(|id| state.budget_clock(id))
                .and_then(|clock| clock.meter.as_ref())
                .is_some_and(|gate| gate.online(Instant::now()));
            Ok(MeterStatus {
                online,
                paused: !usage.exhausted()
                    && (usage.pending() || (usage.limits.enabled() && !online)),
                exhausted: usage.exhausted(),
                usage,
            })
        };
        let status = if let Some((_, queue)) = &owner {
            queue.meter(process)
        } else {
            process(&mut usage::open(root)?)
        }?;
        if settlement
            && status.exhausted
            && let Some(id) = agent
            && state.poll_budget(id, Instant::now())
        {
            state.cancel(id);
        }
        Ok(status)
    }
}
