use super::{handoff::reap_in_db, service::KernelInner, token::ProcessTokenRegistry};
use crate::{
    artifacts::{ArtifactError as E, Result},
    git_exec::tree,
};
use lockbay_core::{GoalId, ProcessId, ProcessState};
use lockbay_store::Blackboard;
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::PathBuf,
    process::{Child, ChildStdin},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

/// 跟踪单进程有效执行时长，支持 `Paused` / `WaitingInput` 时暂停预算时钟。
#[derive(Debug)]
pub(super) struct ExecClock {
    elapsed: Duration,
    running_since: Option<Instant>,
}

impl ExecClock {
    pub(super) fn start_running() -> Self {
        Self {
            elapsed: Duration::ZERO,
            running_since: Some(Instant::now()),
        }
    }

    pub(super) fn pause(&mut self) {
        if let Some(started) = self.running_since.take() {
            self.elapsed = self.elapsed.saturating_add(started.elapsed());
        }
    }

    pub(super) fn resume(&mut self) {
        if self.running_since.is_none() {
            self.running_since = Some(Instant::now());
        }
    }

    pub(super) fn elapsed_ms(&self) -> u64 {
        let active = self
            .running_since
            .map(|started| started.elapsed())
            .unwrap_or(Duration::ZERO);
        let total = self.elapsed.saturating_add(active).as_millis();
        u64::try_from(total).unwrap_or(u64::MAX)
    }

    #[cfg(test)]
    pub(super) fn is_paused(&self) -> bool {
        self.running_since.is_none()
    }
}

pub(super) struct LiveChild {
    pub process_id: ProcessId,
    pub goal_id: GoalId,
    pub workspace_id: String,
    pub db_path: PathBuf,
    pub cancel: Arc<AtomicBool>,
    pub clock: ExecClock,
    pub max_exec_ms: Option<u64>,
    pub stdin: Option<ChildStdin>,
    pub child: Child,
    pub guard: tree::Guard,
}

impl LiveChild {
    pub(super) fn send_line(&mut self, text: &str) -> Result<()> {
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(E::Conflict("Child process stdin closed".into()));
        };
        stdin.write_all(text.as_bytes())?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
        Ok(())
    }

    pub(super) fn kill_tree(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.clock.pause();
        self.stdin.take();
        tree::kill(&mut self.child, &mut self.guard);
    }
}

impl Drop for LiveChild {
    fn drop(&mut self) {
        self.kill_tree();
    }
}

/// 统一管理活跃派生子进程（Worker / Probe / Reviewer）及 `await` 唤醒条件变量。
#[derive(Default)]
pub(super) struct ChildPool {
    live: Mutex<HashMap<ProcessId, Arc<Mutex<LiveChild>>>>,
    state_epoch: Mutex<u64>,
    state_cv: Condvar,
}

impl ChildPool {
    pub(super) fn insert(&self, proc_id: ProcessId, child: Arc<Mutex<LiveChild>>) {
        let mut guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(proc_id, child);
    }

    pub(super) fn get(&self, proc_id: &ProcessId) -> Option<Arc<Mutex<LiveChild>>> {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(proc_id)
            .cloned()
    }

    pub(super) fn remove(&self, proc_id: &ProcessId) -> Option<Arc<Mutex<LiveChild>>> {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(proc_id)
    }

    pub(super) fn live_ids_for_goal(&self, goal_id: &GoalId) -> HashSet<ProcessId> {
        let guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .iter()
            .filter(|(_, arc)| arc.lock().is_ok_and(|c| c.goal_id == *goal_id))
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub(super) fn all_handles(&self) -> Vec<Arc<Mutex<LiveChild>>> {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect()
    }

    pub(super) fn epoch(&self) -> u64 {
        *self.state_epoch.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn notify_changed(&self) {
        let mut epoch = self.state_epoch.lock().unwrap_or_else(|e| e.into_inner());
        *epoch = epoch.wrapping_add(1);
        self.state_cv.notify_all();
    }

    pub(super) fn wait_changed(&self, seen_epoch: u64, timeout: Duration) {
        let guard = self.state_epoch.lock().unwrap_or_else(|e| e.into_inner());
        if *guard == seen_epoch {
            let _ = self.state_cv.wait_timeout(guard, timeout);
        }
    }

    pub(super) fn cancel_goal_children(&self, inner: &Arc<KernelInner>, goal_id: &GoalId) {
        let victims: Vec<Arc<Mutex<LiveChild>>> = {
            let mut guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<_> = guard
                .iter()
                .filter(|(_, arc)| arc.lock().is_ok_and(|c| c.goal_id == *goal_id))
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| guard.remove(&id)).collect()
        };
        for arc in victims {
            let (pid, ws_id, db_path, elapsed_ms) = {
                let mut child = arc.lock().unwrap_or_else(|e| e.into_inner());
                let ms = child.clock.elapsed_ms();
                child.kill_tree();
                (
                    child.process_id.clone(),
                    child.workspace_id.clone(),
                    child.db_path.clone(),
                    ms,
                )
            };
            inner.budgets.add_retired_ms(goal_id, elapsed_ms);
            inner.tokens.revoke_process(&pid);
            if let Ok(mut board) = Blackboard::new(&db_path) {
                let _ = board.cancel_open_asks(&pid);
                let _ = reap_in_db(
                    inner,
                    &mut board,
                    &ws_id,
                    &pid,
                    (ProcessState::Cancelled, "Cancelled with parent goal".into()),
                );
            }
        }
        self.notify_changed();
    }

    pub(super) fn kill_workspace_children(
        &self,
        tokens: &ProcessTokenRegistry,
        workspace_id: &str,
    ) {
        let victims: Vec<Arc<Mutex<LiveChild>>> = {
            let mut guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<_> = guard
                .iter()
                .filter(|(_, arc)| arc.lock().is_ok_and(|c| c.workspace_id == workspace_id))
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| guard.remove(&id)).collect()
        };
        for arc in victims {
            if let Ok(mut child) = arc.lock() {
                tokens.revoke_process(&child.process_id);
                child.kill_tree();
            }
        }
        self.notify_changed();
    }

    pub(super) fn kill_all(&self, tokens: &ProcessTokenRegistry) {
        let drained: Vec<_> = self
            .live
            .lock()
            .map(|mut guard| guard.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for arc in drained {
            if let Ok(mut child) = arc.lock() {
                tokens.revoke_process(&child.process_id);
                child.kill_tree();
            }
        }
        self.notify_changed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exec_clock_pauses_and_resumes_cleanly() {
        let mut clock = ExecClock::start_running();
        assert!(!clock.is_paused());
        clock.pause();
        assert!(clock.is_paused());
        clock.resume();
        assert!(!clock.is_paused());
    }
}
