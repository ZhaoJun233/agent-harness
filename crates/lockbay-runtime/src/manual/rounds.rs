use super::{scheduled_task::Execution, scope::Transcript, *};
use crate::tasks::journal;
use lockbay_store::Step;
use std::{path::Path, time::Duration};

impl Execution<'_> {
    pub(super) fn rounds(&self, id: &SafeId, cwd: &Path) -> Result<(bool, String)> {
        let w = self.worker;
        let mut feedback = None;
        for n in 1..=if w.config.auto_fix { 2 } else { 1 } {
            self.wait_meter()?;
            let prompt =
                journal::prompt(&w.queue.path, id, &self.task.prompt, feedback.as_deref())?;
            let env = launch::Env {
                agent: w.agent.clone(),
                ws: w.ctx.workspace_id.clone(),
                port: w.ctx.api_port,
                task: Some((id.to_string(), prompt)),
            };
            self.banner(id, n)?;
            let request = Start {
                preset_id: w.config.preset_id,
                custom_cmd: w.config.custom_cmd.clone(),
                ..Default::default()
            };
            let spec = launch::make(&request, cwd, &env)?;
            if let Some(cmd) = &request.custom_cmd
                && !self.permit(cmd, cwd)?
            {
                return Ok((false, "Command rejected by user".into()));
            }
            self.summary()?;
            self.checkpoint()?;
            let mut pump = io::Pump {
                hub: &w.hub,
                id: &w.agent,
                token: self.token,
                timeout: Duration::from_secs_f64(w.config.task_timeout_sec),
                verify: false,
                timed_out: false,
            };
            let mut spawned = false;
            let main = pump.run(&spec, &mut spawned);
            self.save_budget()?;
            let main = main?;
            self.retire_requests();
            self.wait_meter()?;
            let summary = self.summary()?;
            let verify = self
                .task
                .verify_cmd
                .as_deref()
                .filter(|s| !s.trim().is_empty());
            if main != 0 || verify.is_none() {
                return Ok(outcome(main == 0, summary));
            }
            let cmd = verify.unwrap_or_default();
            if !self.permit(cmd, cwd)? {
                return Ok((false, "[Policy DENIED] verify_cmd rejected.".into()));
            }
            {
                let mut s = w.hub.state();
                self.checkpoint()?;
                self.owner.update(Step::Verify, &w.ctx.notify)?;
                s.status(&w.agent, "VERIFYING");
                s.output(
                    &w.agent,
                    format!("\r\n[Lockbay] Running verify_cmd: {cmd}\r\n"),
                );
            }
            self.summary()?;
            let spec = launch::verify(cmd, cwd, &env)?;
            pump.verify = true;
            pump.timeout = Duration::from_secs_f64(w.config.verify_timeout_sec);
            let code = pump.run(&spec, &mut spawned);
            self.save_budget()?;
            let code = code?;
            self.retire_requests();
            self.wait_meter()?;
            let summary = self.summary()?;
            if code == 0 || n == 2 || !w.config.auto_fix || pump.timed_out {
                return Ok(outcome(code == 0, summary));
            }
            {
                let mut s = w.hub.state();
                self.checkpoint()?;
                self.owner.update(Step::NextRound, &w.ctx.notify)?;
                s.status(&w.agent, "RUNNING");
            }
            feedback = Some(summary);
        }
        Err(E::Invalid("Invalid task round".into()))
    }
    fn banner(&self, id: &SafeId, n: usize) -> Result<()> {
        let w = self.worker;
        let mut stream = Transcript::new(journal::log(&w.queue.path, id)?);
        stream.record(&format!(
            "\n=== Round {n} ({}) ===\n",
            if n == 1 { "Initial" } else { "Auto-Fix" }
        ));
        stream.summary()?;
        if let Some(r) = w.hub.state().runs.get_mut(&w.agent) {
            r.stream = Some(stream);
        }
        Ok(())
    }
    fn summary(&self) -> Result<String> {
        let w = self.worker;
        w.hub
            .state()
            .runs
            .get_mut(&w.agent)
            .and_then(|r| r.stream.as_mut())
            .ok_or_else(|| E::Conflict("Terminal stopped".into()))?
            .summary()
    }
    fn retire_requests(&self) {
        self.worker.hub.state().cancel(&self.worker.agent);
    }
}
fn outcome(ok: bool, summary: String) -> (bool, String) {
    (
        ok,
        if summary.is_empty() {
            if ok { "Completed" } else { "Task failed" }.into()
        } else {
            summary
        },
    )
}
