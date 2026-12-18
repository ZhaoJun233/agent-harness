use super::{
    budget_tracker::{clear_process_usage_state, flush_pending_usage},
    child_monitor::ChildMeta,
    exit_merge::{
        ExitDisposition, ExitRole, ExitSignals, TerminalFrameOutcome, merge_exit_outcome,
        verdict_satisfied,
    },
    gc_worktree::cleanup_process_worktree,
    handoff::reap_in_db,
    review_bundle::remove_review_bundle,
    root_guard::RootConfig,
    rpc_wire::KernelNotice,
    service::KernelInner,
    wire::ProcessView,
};
use crate::worktrees::Worktree;
use lockbay_core::{GoalId, ProcessId, ProcessKind, ProcessState};
use lockbay_store::{Blackboard, ProcessStatePatch};
use std::{
    path::Path,
    sync::{Arc, atomic::Ordering},
    thread,
    time::{Duration, Instant},
};

/// 复用 `worktrees::Worktree::complete_snapshot` 安全冻结 Worker 提交（禁 hooks/fsmonitor、剥离受保护 env-link、带超时与 `CREATE_NO_WINDOW`）。
pub(super) fn freeze_worker_snapshot(repo_root: &Path, proc_id: &ProcessId) -> Option<String> {
    let wt = Worktree::locate(repo_root, proc_id.as_safe_id()).ok()?;
    wt.complete_snapshot().ok()
}

pub(super) fn settle_child_panic(inner: &Arc<KernelInner>, meta: &ChildMeta) {
    let _ = flush_pending_usage(&meta.db_path, &meta.goal_id, &meta.proc_id);
    clear_process_usage_state(&meta.db_path, &meta.proc_id);
    if let Some(arc) = inner.children.remove(&meta.proc_id)
        && let Ok(mut child) = arc.lock()
    {
        inner
            .budgets
            .add_retired_ms(&meta.goal_id, child.clock.elapsed_ms());
        child.kill_tree();
    }
    inner.tokens.revoke_process(&meta.proc_id);
    inner.coord.forget_process(&meta.proc_id);
    if let Ok(mut board) = Blackboard::new(&meta.db_path) {
        let _ = board.cancel_open_asks(&meta.proc_id);
        let _ = board.update_process_state(
            &meta.proc_id,
            &ProcessStatePatch {
                next_state: ProcessState::Failed,
                worktree_path: None,
                snapshot_commit: None,
                exit_summary: Some("Child monitor panicked".into()),
            },
        );
        if let Ok(reaped) = board.update_process_state(
            &meta.proc_id,
            &ProcessStatePatch {
                next_state: ProcessState::Reaped,
                worktree_path: None,
                snapshot_commit: None,
                exit_summary: None,
            },
        ) {
            inner.emit(KernelNotice::ProcessReaped {
                workspace_id: meta.workspace_id.clone(),
                payload: ProcessView::from(reaped),
            });
        }
    }
    if meta.kind == ProcessKind::Reviewer {
        remove_review_bundle(&meta.repo_root, &meta.goal_id, &meta.proc_id);
        let _ = cleanup_process_worktree(&meta.repo_root, &meta.proc_id);
    }
    inner.children.notify_changed();
}

pub(super) fn settle_root_panic(inner: &Arc<KernelInner>, cfg: &RootConfig, proc_id: &ProcessId) {
    let _ = flush_pending_usage(&cfg.db_path, &cfg.goal_id, proc_id);
    clear_process_usage_state(&cfg.db_path, proc_id);
    inner.tokens.revoke_process(proc_id);
    inner.coord.forget_process(proc_id);
    let removed = {
        let candidate = inner
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&cfg.goal_id)
            .cloned();
        match candidate {
            Some(arc) if arc.lock().ok().is_some_and(|r| r.process_id == *proc_id) => {
                let mut roots = inner.roots.lock().unwrap_or_else(|e| e.into_inner());
                match roots.get(&cfg.goal_id) {
                    Some(cur) if Arc::ptr_eq(cur, &arc) => roots.remove(&cfg.goal_id),
                    _ => None,
                }
            }
            _ => None,
        }
    };
    if let Some(arc) = removed
        && let Ok(mut live) = arc.lock()
    {
        inner
            .budgets
            .add_retired_ms(&cfg.goal_id, live.clock.elapsed_ms());
        live.kill_tree();
    }
    cfg.terminals
        .mark_process_channel_ended(proc_id.as_safe_id());
    if let Ok(mut board) = Blackboard::new(&cfg.db_path) {
        let _ = board.cancel_open_asks(proc_id);
        let _ = reap_in_db(
            inner,
            &mut board,
            &cfg.workspace_id,
            proc_id,
            (ProcessState::Failed, "Root monitor panicked".into()),
        );
    }
    inner.children.notify_changed();
}
/// Reviewer 未提交结构化 `verdict` 时绝不视为通过。
fn reviewer_has_verdict(db_path: &Path, goal_id: &GoalId, proc_id: &ProcessId) -> bool {
    let Ok(board) = Blackboard::new(db_path) else {
        return false;
    };
    board
        .list_verdicts(goal_id)
        .is_ok_and(|rows| rows.iter().any(|row| row.reviewer_process_id == *proc_id))
}

fn resolve_child_outcome(meta: &ChildMeta, disposition: ExitDisposition) -> (ProcessState, String) {
    match disposition {
        ExitDisposition::Cancelled => (ProcessState::Cancelled, format!("{} cancelled", meta.kind)),
        ExitDisposition::Completed => {
            let reviewer = meta.kind == ProcessKind::Reviewer;
            let verdict_present =
                !reviewer || reviewer_has_verdict(&meta.db_path, &meta.goal_id, &meta.proc_id);
            if verdict_satisfied(reviewer, verdict_present) {
                (
                    ProcessState::Completed,
                    format!("{} completed cleanly", meta.kind),
                )
            } else {
                (
                    ProcessState::Failed,
                    "Reviewer exited without verdict".to_owned(),
                )
            }
        }
        ExitDisposition::Failed { summary } => {
            (ProcessState::Failed, format!("{} {summary}", meta.kind))
        }
        other => (ProcessState::Failed, format!("{} {other:?}", meta.kind)),
    }
}

/// 以真实退出码 + 协议终帧 + stderr + 取消标记合并子进程终态；Reviewer 无 verdict 绝不判 Completed。
pub(super) fn reap_exited_child(
    inner: &Arc<KernelInner>,
    meta: &ChildMeta,
    outcome: TerminalFrameOutcome,
    stderr_present: bool,
) {
    let cancelled = meta.cancel.load(Ordering::Acquire);
    let removed = inner.children.remove(&meta.proc_id);
    let mut exited = false;
    let mut exit_ok = false;
    let mut exit_code: Option<i32> = None;
    if let Some(arc) = removed {
        let mut child = arc.lock().unwrap_or_else(|e| e.into_inner());
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            match child.child.try_wait() {
                Ok(Some(status)) => {
                    exited = true;
                    exit_ok = status.success();
                    exit_code = status.code();
                    break;
                }
                Ok(None) => thread::sleep(Duration::from_millis(20)),
                Err(_) => break,
            }
        }
        inner
            .budgets
            .add_retired_ms(&meta.goal_id, child.clock.elapsed_ms());
        child.kill_tree();
    }
    inner.tokens.revoke_process(&meta.proc_id);
    inner.coord.forget_process(&meta.proc_id);
    let _ = flush_pending_usage(&meta.db_path, &meta.goal_id, &meta.proc_id);
    clear_process_usage_state(&meta.db_path, &meta.proc_id);
    let signals = ExitSignals {
        exited,
        exit_success: exit_ok,
        exit_code,
        protocol_terminal: outcome != TerminalFrameOutcome::None,
        stderr_present,
        cancelled,
    };
    let (next_state, summary) = resolve_child_outcome(
        meta,
        merge_exit_outcome(signals, ExitRole::DerivedChild, outcome),
    );
    let summary = super::redaction::redact_text(&summary);
    let snapshot_commit =
        if next_state == ProcessState::Completed && meta.kind == ProcessKind::Worker {
            freeze_worker_snapshot(&meta.repo_root, &meta.proc_id)
        } else {
            None
        };
    if let Ok(mut board) = Blackboard::new(&meta.db_path) {
        let _ = board.cancel_open_asks(&meta.proc_id);
        if let Ok(Some(rec)) = board.get_process(&meta.proc_id)
            && rec.state.is_live()
        {
            let _ = board.update_process_state(
                &meta.proc_id,
                &ProcessStatePatch {
                    next_state,
                    worktree_path: None,
                    snapshot_commit,
                    exit_summary: Some(summary),
                },
            );
            if let Ok(reaped) = board.update_process_state(
                &meta.proc_id,
                &ProcessStatePatch {
                    next_state: ProcessState::Reaped,
                    worktree_path: None,
                    snapshot_commit: None,
                    exit_summary: None,
                },
            ) {
                inner.emit(KernelNotice::ProcessReaped {
                    workspace_id: meta.workspace_id.clone(),
                    payload: ProcessView::from(reaped),
                });
            }
        }
    }
    if meta.kind == ProcessKind::Reviewer {
        remove_review_bundle(&meta.repo_root, &meta.goal_id, &meta.proc_id);
        let _ = cleanup_process_worktree(&meta.repo_root, &meta.proc_id);
    }
    inner.children.notify_changed();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .ok();
        let Some(out) = out else {
            panic!("git command failed to spawn");
        };
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    #[test]
    fn freeze_worker_snapshot_skips_git_hooks_and_excludes_protected_env_files() {
        let temp = tempdir().ok();
        let Some(temp) = temp else {
            panic!("tempdir failed");
        };
        let repo = temp.path().join("repo");
        let _ = fs::create_dir_all(&repo);
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Test"]);
        git(&repo, &["config", "user.email", "t@local"]);
        let _ = fs::write(repo.join("README.md"), "hello\n");
        let _ = fs::write(repo.join(".env"), "SECRET=123\n");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-m", "init"]);

        let marker = temp.path().join("hook_ran.txt");
        let hook_path = repo.join(".git/hooks/pre-commit");
        let _ = fs::write(
            &hook_path,
            format!(
                "#!/bin/sh\necho PWNED > \"{}\"\nexit 1\n",
                marker.to_string_lossy().replace('\\', "/")
            ),
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755));
        }

        let proc_id: ProcessId = "proc-snaptest1".parse().unwrap_or_else(|_| unreachable!());
        let wt = Worktree::locate(&repo, proc_id.as_safe_id()).ok();
        let Some(wt) = wt else {
            panic!("locate worktree failed");
        };
        assert!(wt.create(None).is_ok());
        let wt_dir = repo.join(".lockbay/worktrees").join(proc_id.as_str());
        let _ = fs::write(wt_dir.join("work.txt"), "safe change\n");
        let _ = fs::write(wt_dir.join(".env"), "LEAK=should-not-commit\n");

        let sha = freeze_worker_snapshot(&repo, &proc_id);
        let Some(sha) = sha else {
            panic!("freeze_worker_snapshot returned None");
        };
        assert_eq!(sha.len(), 40);
        assert!(!marker.exists(), "pre-commit hook must NEVER execute");
        let files = git(&repo, &["show", "--pretty=", "--name-only", &sha]);
        assert!(files.contains("work.txt"), "expected work.txt in {files}");
        assert!(
            !files.contains(".env"),
            "protected .env must NOT be committed: {files}"
        );
    }

    #[test]
    fn reviewer_without_recorded_verdict_is_never_treated_as_pass() {
        let temp = tempdir().ok();
        let Some(temp) = temp else {
            panic!("tempdir failed");
        };
        let gid: GoalId = "goal-rv1".parse().unwrap_or_else(|_| unreachable!());
        let pid: ProcessId = "proc-rv1".parse().unwrap_or_else(|_| unreachable!());
        let missing = temp.path().join("missing-review-db");
        assert!(!reviewer_has_verdict(&missing, &gid, &pid));
        assert!(!verdict_satisfied(true, false));
    }
}
