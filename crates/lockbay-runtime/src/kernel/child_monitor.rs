use super::{
    budget_tracker::ingest_stdout_usage,
    budget_tree::cascade_kill_goal,
    gc_worktree::cleanup_process_worktree,
    review_bundle::remove_review_bundle,
    root_monitor::read_bounded_line,
    rpc_wire::KernelNotice,
    service::KernelInner,
    transcript::{TranscriptFormat, parse_line},
    wire::ProcessView,
};
use crate::{manual::Terminals, worktrees::Worktree};
use lockbay_core::{GoalId, ProcessId, ProcessKind, ProcessState};
use lockbay_store::{Blackboard, NewTranscriptEvent, ProcessStatePatch};
use std::{
    io::{BufReader, Read},
    path::{Path, PathBuf},
    process::{ChildStderr, ChildStdout},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

pub(super) struct ChildMeta {
    pub workspace_id: String,
    pub goal_id: GoalId,
    pub proc_id: ProcessId,
    pub kind: ProcessKind,
    pub preset_id: String,
    pub repo_root: PathBuf,
    pub db_path: PathBuf,
    pub terminals: Terminals,
    pub cancel: Arc<AtomicBool>,
}

pub(super) struct ChildMonitorSpec {
    pub meta: ChildMeta,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
}

/// 复用 `worktrees::Worktree::complete_snapshot` 安全冻结 Worker 提交（禁 hooks/fsmonitor、剥离受保护 env-link、带超时与 `CREATE_NO_WINDOW`）。
pub(super) fn freeze_worker_snapshot(repo_root: &Path, proc_id: &ProcessId) -> Option<String> {
    let wt = Worktree::locate(repo_root, proc_id.as_safe_id()).ok()?;
    wt.complete_snapshot().ok()
}

pub(super) fn spawn_child_monitors(inner: &Arc<KernelInner>, spec: ChildMonitorSpec) {
    let ChildMonitorSpec {
        meta,
        stdout,
        mut stderr,
    } = spec;
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut buf) {
            if n == 0 {
                break;
            }
        }
    });
    let inner_ref = Arc::clone(inner);
    thread::spawn(move || {
        let format = TranscriptFormat::from_preset(&meta.preset_id);
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            match read_bounded_line(&mut reader, &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    meta.terminals.push_process_output(
                        meta.proc_id.as_safe_id(),
                        format!("{}\r\n", line.trim_end()),
                    );
                    if ingest_stdout_usage(&meta.db_path, &meta.goal_id, &meta.proc_id, &line)
                        && Blackboard::new(&meta.db_path)
                            .and_then(|b| b.goal_usage(&meta.goal_id))
                            .is_ok_and(|u| u.exhausted())
                    {
                        cascade_kill_goal(
                            &inner_ref,
                            &meta.repo_root,
                            &meta.goal_id,
                            "Goal usage budget exhausted",
                        );
                        return;
                    }
                    for item in parse_line(format, &line) {
                        let _ = inner_ref.append_and_publish_transcript(
                            &meta.db_path,
                            &NewTranscriptEvent {
                                goal_id: meta.goal_id.clone(),
                                process_id: meta.proc_id.clone(),
                                kind: item.kind,
                                payload_json: item.payload_json,
                            },
                        );
                    }
                }
            }
        }
        if !meta.cancel.load(Ordering::Acquire) {
            reap_exited_child(&inner_ref, &meta);
        }
    });
}

fn reap_exited_child(inner: &Arc<KernelInner>, meta: &ChildMeta) {
    let removed = inner.children.remove(&meta.proc_id);
    let mut exit_ok = false;
    let mut exit_code: Option<i32> = None;
    if let Some(arc) = removed {
        let mut child = arc.lock().unwrap_or_else(|e| e.into_inner());
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            match child.child.try_wait() {
                Ok(Some(status)) => {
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
    let snapshot_commit = if exit_ok && meta.kind == ProcessKind::Worker {
        freeze_worker_snapshot(&meta.repo_root, &meta.proc_id)
    } else {
        None
    };
    let next_state = if exit_ok {
        ProcessState::Completed
    } else {
        ProcessState::Failed
    };
    let summary = if exit_ok {
        format!("{} completed cleanly", meta.kind)
    } else {
        format!("{} exited with code {:?}", meta.kind, exit_code)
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
}
