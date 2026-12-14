use super::{Answer, E, Notify, Result, SafeId, Terminals, approval::Question, risk};
use schemars::JsonSchema;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tokio::sync::oneshot;

#[derive(Serialize, JsonSchema)]
pub struct CheckResult {
    pub risk_level: &'static str,
    pub allowed: bool,
    pub reason: String,
}

pub struct HookDecision {
    result: CheckResult,
    ticket: Option<Ticket>,
}

// A disconnected HTTP client drops the handler future. Its ticket only revokes
// that request, not someone else's decision for the same agent or a later run.
struct Ticket {
    owner: Terminals,
    key: String,
    rx: oneshot::Receiver<bool>,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        let mut state = self.owner.state();
        if let Some(i) = state
            .pending
            .iter()
            .position(|p| p.request.request_id == self.key)
        {
            state.cancel_pending(i);
        }
    }
}
impl HookDecision {
    pub async fn resolve(mut self) -> CheckResult {
        if let Some(mut ticket) = self.ticket.take() {
            self.result.allowed = matches!(
                tokio::time::timeout(std::time::Duration::from_secs(3600), &mut ticket.rx).await,
                Ok(Ok(true))
            );
        }
        self.result
    }
}
fn sandbox(repo: &Path, cwd: &Path) -> PathBuf {
    if let Ok(dir) = dunce::canonicalize(cwd) {
        for name in [".lockbay", ".harness"] {
            let area = repo.join(name).join("worktrees");
            if let Ok(relative) = dir.strip_prefix(&area)
                && let Some(part) = relative.components().next()
            {
                return area.join(part);
            }
        }
    }
    repo.to_owned()
}
impl Terminals {
    pub fn check(
        &self,
        agent: &SafeId,
        cmd: String,
        location: (&Path, &Path),
        notify: Notify,
    ) -> Result<HookDecision> {
        let id = agent.to_string();
        let (repo, cwd) = location;
        let mut s = self.state();
        if self.is_closed()
            || s.draining
            || s.runs
                .get(&id)
                .is_some_and(|r| r.stop.load(std::sync::atomic::Ordering::Acquire))
        {
            return Err(E::Conflict("Workspace session is closing".into()));
        }
        if !s.slots.agents.iter().any(|a| a.agent_id == id) {
            return Err(E::Forbidden(format!("Unknown agent slot: '{id}'")));
        }
        if s.runs
            .get(&id)
            .is_some_and(|r| r.task.is_some() && !r.hook_open)
        {
            return Err(E::Conflict("No active task process for this hook".into()));
        }
        let root = s
            .runs
            .get(&id)
            .filter(|r| r.worktree)
            .map(|r| r.cwd.clone())
            .unwrap_or_else(|| sandbox(repo, cwd));
        let (risk_level, allowed, reason, ticket) = match risk::evaluate(&cmd, cwd, &root) {
            risk::Risk::Safe if s.meter_blocked(&id) => return Err(super::meter::paused()),
            risk::Risk::Safe => (
                "SAFE",
                true,
                "Allowed inside active workspace sandbox".into(),
                None,
            ),
            risk::Risk::Blocked => ("BLOCKED", false, risk::BLOCKED.into(), None),
            risk::Risk::Ask(action, _)
                if s.reuse(&id, action, lockbay_store::audit::Outcome::HookReuse)? =>
            {
                (
                    "SAFE",
                    true,
                    format!("Cached task-level approval for '{action}'"),
                    None,
                )
            }
            risk::Risk::Ask(action, reason) => {
                let (tx, rx) = oneshot::channel();
                let q = Question {
                    action,
                    reason: reason.clone(),
                    command: cmd,
                    cwd: cwd.into(),
                };
                let key = s.register(&id, q, Answer::Hook(tx), notify)?;
                (
                    "REQUIRES_APPROVAL",
                    false,
                    reason,
                    Some(Ticket {
                        owner: self.clone(),
                        key,
                        rx,
                    }),
                )
            }
        };
        Ok(HookDecision {
            result: CheckResult {
                risk_level,
                allowed,
                reason,
            },
            ticket,
        })
    }
}
