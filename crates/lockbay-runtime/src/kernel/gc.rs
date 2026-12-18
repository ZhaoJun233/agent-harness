use super::{
    gc_worktree::{cleanup_process_worktree, collect_proc_worktree_ids, is_expired},
    handoff::reap_in_db,
    phase2b_wire::GcReport,
    rpc_wire::KernelNotice,
    service::AgentOsKernel,
};
use crate::{
    artifacts::Result,
    tasks::{logs::db_path, map_board_err},
};
use lockbay_core::{GoalState, ProcessId, ProcessKind, ProcessState};
use lockbay_store::Blackboard;
use std::{collections::HashSet, fs, path::Path, time::Duration};

pub const DEFAULT_WORKTREE_TTL_SECS: u64 = 24 * 3600;

impl AgentOsKernel {
    pub(super) fn live_process_ids(&self) -> HashSet<ProcessId> {
        let mut live = HashSet::new();
        let root_handles: Vec<_> = self
            .inner
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        for arc in root_handles {
            if let Ok(r) = arc.lock() {
                live.insert(r.process_id.clone());
            }
        }
        for arc in self.inner.children.all_handles() {
            if let Ok(c) = arc.lock() {
                live.insert(c.process_id.clone());
            }
        }
        for pid in self.inner.spawning.snapshot() {
            live.insert(pid);
        }
        live
    }

    /// Stage-2 分层 Worktree 清理：先扫盘再读存活快照，杜绝与 `SpawningSet` 逆序 TOCTOU 误删。
    pub fn gc_worktrees(&self, repo_root: &Path, ttl: Duration) -> Result<GcReport> {
        let candidates = collect_proc_worktree_ids(repo_root);
        let live = self.live_process_ids();
        let db = db_path(repo_root)?;
        let board = db.exists().then(|| Blackboard::new(&db).ok()).flatten();
        let mut removed = 0usize;
        for pid in candidates {
            if live.contains(&pid) {
                continue;
            }
            let should_remove = match board
                .as_ref()
                .and_then(|b| b.get_process(&pid).ok().flatten())
            {
                None => true,
                Some(proc_rec) if proc_rec.state.is_live() => false,
                Some(proc_rec) => {
                    let goal_terminal = board
                        .as_ref()
                        .and_then(|b| b.get_goal(&proc_rec.goal_id).ok().flatten())
                        .is_none_or(|g| g.state.is_terminal());
                    goal_terminal
                        || proc_rec.kind != ProcessKind::Worker
                        || is_expired(&proc_rec.updated_at, ttl)
                }
            };
            if should_remove
                && !self.live_process_ids().contains(&pid)
                && cleanup_process_worktree(repo_root, &pid)
            {
                removed += 1;
            }
        }
        if let Some(b) = board.as_ref()
            && let Ok(goals) = b.list_goals(None)
        {
            for g in goals.into_iter().filter(|g| g.state.is_terminal()) {
                let rt = repo_root.join(".lockbay/runtime").join(g.goal_id.as_str());
                if rt.is_dir() {
                    let _ = fs::remove_dir_all(&rt);
                }
            }
        }
        Ok(GcReport {
            stale_processes_reaped: 0,
            worktrees_removed: removed,
        })
    }

    /// 守护进程崩溃重启后的启动期孤儿扫盘：将库内无存活句柄的非终态进程置 `Failed -> Reaped` 并清扫孤儿 Worktree。
    pub fn sweep_orphans_on_startup(
        &self,
        repo_root: &Path,
        workspace_id: &str,
    ) -> Result<GcReport> {
        let live = self.live_process_ids();
        let db = db_path(repo_root)?;
        let mut stale_reaped = 0usize;
        if db.exists() {
            let mut board = Blackboard::new(&db).map_err(map_board_err)?;
            let goals = board.list_goals(None).map_err(map_board_err)?;
            for goal in goals {
                let procs = board.list_processes(&goal.goal_id).map_err(map_board_err)?;
                for proc_rec in procs {
                    if proc_rec.state.is_live() && !live.contains(&proc_rec.process_id) {
                        self.inner.tokens.revoke_process(&proc_rec.process_id);
                        let _ = board.cancel_open_asks(&proc_rec.process_id);
                        let ws = if goal.workspace_id.is_empty() {
                            workspace_id
                        } else {
                            goal.workspace_id.as_str()
                        };
                        reap_in_db(
                            &self.inner,
                            &mut board,
                            ws,
                            &proc_rec.process_id,
                            (
                                ProcessState::Failed,
                                "Reaped on daemon startup sweep".into(),
                            ),
                        )?;
                        stale_reaped += 1;
                    }
                }
                let has_live_root = self
                    .inner
                    .roots
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(&goal.goal_id);
                if !goal.state.is_terminal() && !has_live_root {
                    let failed = board
                        .update_goal_state(&goal.goal_id, GoalState::Failed)
                        .map_err(map_board_err)?;
                    super::session_meta::mark_failure(
                        &db,
                        &goal.goal_id,
                        "daemon_restart_interrupted",
                        true,
                    );
                    let ws = if failed.workspace_id.is_empty() {
                        workspace_id.to_owned()
                    } else {
                        failed.workspace_id.clone()
                    };
                    let view = super::session_meta::goal_view_with_meta(&board, failed, None);
                    self.inner.emit(KernelNotice::GoalUpdated {
                        workspace_id: ws,
                        payload: view,
                    });
                }
            }
        }
        let wt_report =
            self.gc_worktrees(repo_root, Duration::from_secs(DEFAULT_WORKTREE_TTL_SECS))?;
        Ok(GcReport {
            stale_processes_reaped: stale_reaped,
            worktrees_removed: wt_report.worktrees_removed,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lockbay_core::GoalId;
    use tempfile::tempdir;

    #[test]
    fn gc_worktrees_never_deletes_reserved_spawning_worktree() {
        let temp = tempdir().ok();
        let Some(temp) = temp else {
            panic!("tempdir failed");
        };
        let repo = temp.path().join("repo");
        let data = temp.path().join("data");
        let _ = fs::create_dir_all(&repo);
        let _ = fs::create_dir_all(&data);
        let kernel = AgentOsKernel::new(data, 0, None);

        let gid: GoalId = "goal-spawngc1".parse().unwrap_or_else(|_| unreachable!());
        let pid: ProcessId = "proc-inflight1".parse().unwrap_or_else(|_| unreachable!());
        let wt_dir = repo.join(".lockbay/worktrees").join(pid.as_str());
        let _ = fs::create_dir_all(&wt_dir);
        let _ = fs::write(wt_dir.join("in_flight.txt"), "creating");

        // 模拟在途创建：尚无 DB 行且尚未进 children，但持有 SpawningSet 预留。
        let guard = kernel.inner.spawning.reserve_root(pid.clone(), gid);
        let report = kernel.gc_worktrees(&repo, Duration::ZERO).ok();
        assert!(report.is_some_and(|r| r.worktrees_removed == 0));
        assert!(
            wt_dir.is_dir(),
            "reserved spawning worktree must survive GC"
        );

        // 预留释放且仍无 DB 行（模拟异常中断孤儿）后，GC 正常回收。
        drop(guard);
        let report = kernel.gc_worktrees(&repo, Duration::ZERO).ok();
        assert!(report.is_some_and(|r| r.worktrees_removed == 1));
        assert!(!wt_dir.exists(), "released orphan worktree must be reaped");
    }

    #[test]
    fn live_snapshot_releases_roots_lock_before_waiting_on_live_lock() {
        use super::super::exec_handle::{LiveRoot, RootState};
        use super::super::paths::PathScope;
        use super::super::policy_gate::{PolicyContext, PolicyGate};
        use super::super::root_guard::RootConfig;
        use lockbay_core::{CapMask, IsolationMode, PermissionMode, ProcessKind};
        use std::sync::{Arc, Mutex, atomic::AtomicBool, mpsc};

        let temp = tempdir().ok();
        let Some(temp) = temp else {
            panic!("tempdir failed");
        };
        let repo = temp.path().join("repo");
        let data = temp.path().join("data");
        let _ = fs::create_dir_all(&repo);
        let _ = fs::create_dir_all(&data);
        let kernel = AgentOsKernel::new(data, 0, None);
        let gid: GoalId = "goal-bee2gc1".parse().unwrap_or_else(|_| unreachable!());
        let pid: ProcessId = "proc-bee2gc1".parse().unwrap_or_else(|_| unreachable!());
        let gate = PolicyGate::new(PolicyContext {
            kind: ProcessKind::Root,
            cap_mask: CapMask::for_kind(ProcessKind::Root),
            permission_mode: PermissionMode::Auto,
            isolation_mode: IsolationMode::SharedReadWrite,
            scope: PathScope::new(&repo, vec![]).unwrap_or_else(|_| unreachable!()),
        })
        .unwrap_or_else(|_| unreachable!());
        let cfg = RootConfig {
            workspace_id: "ws-bee2".into(),
            repo_root: repo.clone(),
            db_path: repo.join(".harness/blackboard.db"),
            goal_id: gid.clone(),
            prompt: "p".into(),
            preset_id: "claude".into(),
            model_name: None,
            reasoning_effort: None,
            custom_cmd: None,
            isolation_mode: IsolationMode::SharedReadWrite,
            permission_mode: PermissionMode::Auto,
            skills_index_path: repo.join("skills.json"),
            max_turns: 4,
            context_threshold_pct: 80,
            terminals: crate::manual::Terminals::default(),
            policy_gate: gate,
            max_exec_ms: None,
        };
        let live = Arc::new(Mutex::new(LiveRoot {
            process_id: pid.clone(),
            generation: 1,
            turns: 1,
            config: cfg,
            cancel: Arc::new(AtomicBool::new(false)),
            clock: super::super::child_proc::ExecClock::start_running(),
            stdin: None,
            state: RootState::IdleForTurn,
            exec_seq: 1,
            cwd: repo,
            single_turn: true,
            launcher: None,
            on_running: None,
            exec: None,
        }));
        kernel
            .inner
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(gid, Arc::clone(&live));
        let live_guard = live.lock().unwrap_or_else(|e| e.into_inner());
        let (tx, rx) = mpsc::channel();
        let active = kernel.clone();
        let handle = std::thread::spawn(move || {
            let mut ids = active.live_process_ids();
            let _ = tx.send(ids.remove(&pid));
            ids
        });
        let mut roots_unlocked = false;
        for _ in 0..200 {
            if kernel.inner.roots.try_lock().is_ok() {
                roots_unlocked = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            roots_unlocked,
            "global roots lock must be released before attempting live lock"
        );
        assert!(
            rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "snapshot should still be waiting on the held live lock"
        );
        drop(live_guard);
        assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false));
        assert!(handle.join().is_ok());
    }
}
