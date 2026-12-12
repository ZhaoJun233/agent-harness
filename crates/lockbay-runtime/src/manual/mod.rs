mod approval;
mod draft;
mod hook;
mod hub;
mod io;
mod launch;
mod lifecycle;
mod risk;
mod rounds;
mod schedule_config;
mod scheduled_task;
mod scheduler;
mod scope;
mod wire;
mod worker;
use crate::{
    AgentSlot, Agents,
    artifacts::{ArtifactError as E, Result},
    pty::Size,
};
use chrono::Utc;
pub use hook::{CheckResult, HookDecision};
pub use hub::Subscription;
pub use io::PtyTimeout;
pub use lifecycle::StartContext;
use lockbay_core::{SafeId, TerminalLine};
pub use schedule_config::{ScheduleConfig, ScheduleState};
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::AtomicBool,
        mpsc::{Sender, SyncSender},
    },
};
use tokio::sync::{broadcast, watch};
use uuid::Uuid;
pub use wire::{Approval, Decision, Killed, Notice, Preset, Start};

pub type Notify = Arc<dyn Fn(Notice) + Send + Sync>;
type Completion = Arc<(Mutex<bool>, Condvar)>;
#[derive(Clone)]
pub struct Terminals(Arc<Shared>);
struct Shared {
    state: Mutex<State>,
    board: Mutex<()>,
    closed: watch::Sender<bool>,
}
struct State {
    slots: Agents,
    channels: HashMap<String, Channel>,
    runs: HashMap<String, Run>,
    pending: Vec<Pending>,
    pool: Option<scheduler::Pool>,
    draining: bool,
}
struct Channel {
    chunks: VecDeque<String>,
    count: usize,
    tx: broadcast::Sender<String>,
    size: Size,
    overlay: String,
}
struct Run {
    token: Uuid,
    stop: Arc<AtomicBool>,
    done: Completion,
    notify: Notify,
    editor: TerminalLine,
    writer: Option<SyncSender<String>>,
    cwd: PathBuf,
    guard: bool,
    context_changed: bool,
    worktree: bool,
    task: Option<scope::TaskOwner>,
    hook_open: bool,
    stream: Option<scope::Transcript>,
    allowed: std::collections::HashSet<String>,
}
struct Pending {
    request: Approval,
    notify: Notify,
    reply: Answer,
    when: std::time::Instant,
}
enum Answer {
    Worker(Sender<bool>),
    Hook(tokio::sync::oneshot::Sender<bool>),
    Input {
        line: String,
        rest: VecDeque<lockbay_core::Line>,
    },
}

pub enum TerminalAction<'a> {
    Input(&'a str),
    Resize { cols: u16, rows: u16 },
}
impl Default for Terminals {
    fn default() -> Self {
        Self(Arc::new(Shared {
            state: Mutex::new(State {
                slots: Agents::default(),
                channels: HashMap::new(),
                runs: HashMap::new(),
                pending: Vec::new(),
                pool: None,
                draining: false,
            }),
            board: Mutex::new(()),
            closed: watch::channel(false).0,
        }))
    }
}
impl Terminals {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn snapshot(&self) -> Agents {
        self.state().slots.clone()
    }
    pub fn counts(&self) -> (usize, usize) {
        let s = self.state();
        (s.runs.len(), s.pending.len())
    }
    pub fn pending(&self) -> Vec<Approval> {
        self.state()
            .pending
            .iter()
            .map(|p| p.request.clone())
            .collect()
    }
    pub fn close(&self) {
        self.0.closed.send_replace(true);
        self.drain_pool(None);
    }
    pub fn is_closed(&self) -> bool {
        *self.0.closed.borrow()
    }
}
impl State {
    fn slot(&mut self, slot: AgentSlot, notify: &Notify) {
        if let Some(old) = self
            .slots
            .agents
            .iter_mut()
            .find(|s| s.agent_id == slot.agent_id)
        {
            *old = slot.clone()
        } else {
            self.slots.agents.push(slot.clone())
        }
        notify(Notice::Slot(slot));
    }
    fn status(&mut self, id: &str, status: &'static str) {
        if let Some(r) = self.runs.get(id)
            && let Some(s) = self.slots.agents.iter_mut().find(|s| s.agent_id == id)
            && s.status != status
        {
            s.status = status;
            (r.notify)(Notice::Slot(s.clone()));
        }
    }
    fn live(&self, id: &str, token: Uuid) -> bool {
        self.runs
            .get(id)
            .is_some_and(|r| r.token == token && !r.stop.load(std::sync::atomic::Ordering::Acquire))
    }
}
#[cfg(unix)]
pub fn run_pty_owner() -> std::io::Result<i32> {
    crate::pty::host()
}
