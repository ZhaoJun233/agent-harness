use crate::{
    child_env,
    git_exec::{self, GitPolicy},
    tasks::logs::db_path,
    worktrees::Worktree,
};
use chrono::{DateTime, Utc};
use lockbay_core::{GoalId, ProcessId};
use lockbay_store::Blackboard;
use std::{collections::BTreeSet, fs, path::Path, process::Command, time::Duration};

const GC_GIT_TIMEOUT: Duration = Duration::from_secs(30);

fn run_git_safe(repo_root: &Path, args: &[&str]) -> Option<std::process::Output> {
    let mut cmd = Command::new("git");
    cmd.args([
        "-c",
        "core.quotepath=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
    ])
    .args(args)
    .current_dir(repo_root)
    .env_clear()
    .envs(child_env::inherited())
    .env("GIT_TERMINAL_PROMPT", "0")
    .env("GIT_NO_REPLACE_OBJECTS", "1");
    git_exec::run(
        &mut cmd,
        GitPolicy {
            timeout: GC_GIT_TIMEOUT,
            stdout_limit: 4 * 1024 * 1024,
            stderr_limit: 64 * 1024,
            truncate_stdout: false,
            cancel: Some(git_exec::shutdown_flag()),
        },
    )
    .ok()
}

fn run_git_ok(repo_root: &Path, args: &[&str]) -> bool {
    run_git_safe(repo_root, args).is_some_and(|out| out.status.success())
}

fn run_git_stdout(repo_root: &Path, args: &[&str]) -> String {
    run_git_safe(repo_root, args)
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default()
}

fn has_proc_artifact(repo_root: &Path, proc_id: &ProcessId) -> bool {
    let id = proc_id.as_str();
    let wt_dir = repo_root.join(".lockbay/worktrees").join(id);
    let manifest = repo_root
        .join(".lockbay/env-links")
        .join(format!("{id}.json"));
    if wt_dir.exists() || manifest.exists() {
        return true;
    }
    if repo_root.join(".git").exists() {
        let ref_name = format!("refs/heads/lockbay/{id}");
        return run_git_ok(repo_root, &["show-ref", "--verify", "--quiet", &ref_name]);
    }
    false
}

/// Stage-2 安全拆解单个 `proc-*` Worktree 与 `refs/heads/lockbay/proc-*` 分支；绝不触碰非 `proc-*` 分支。
pub(super) fn cleanup_process_worktree(repo_root: &Path, proc_id: &ProcessId) -> bool {
    let id = proc_id.as_str();
    if !id.starts_with("proc-") || !has_proc_artifact(repo_root, proc_id) {
        return false;
    }
    if let Ok(wt) = Worktree::locate(repo_root, proc_id.as_safe_id())
        && wt.remove_for_retry().is_ok()
    {
        return true;
    }
    let wt_root = repo_root.join(".lockbay/worktrees");
    let wt_dir = wt_root.join(id);
    if repo_root.join(".git").exists() {
        let _ = run_git_ok(repo_root, &["worktree", "prune"]);
    }
    if let Ok(meta) = fs::symlink_metadata(&wt_dir)
        && !meta.file_type().is_symlink()
        && let (Ok(canon_root), Ok(canon_dir)) =
            (dunce::canonicalize(&wt_root), dunce::canonicalize(&wt_dir))
        && canon_dir.starts_with(&canon_root)
        && canon_dir != canon_root
    {
        let _ = fs::remove_dir_all(&canon_dir);
    }
    if repo_root.join(".git").exists() {
        let _ = run_git_ok(repo_root, &["worktree", "prune"]);
        let ref_name = format!("refs/heads/lockbay/{id}");
        if run_git_ok(repo_root, &["show-ref", "--verify", "--quiet", &ref_name]) {
            let _ = run_git_ok(repo_root, &["update-ref", "-d", &ref_name]);
        }
    }
    let _ = fs::remove_file(
        repo_root
            .join(".lockbay/env-links")
            .join(format!("{id}.json")),
    );
    !has_proc_artifact(repo_root, proc_id)
}

pub(super) fn cleanup_goal_worktrees(repo_root: &Path, goal_id: &GoalId) -> usize {
    let mut removed = 0usize;
    if let Ok(db) = db_path(repo_root)
        && db.exists()
        && let Ok(board) = Blackboard::new(&db)
        && let Ok(procs) = board.list_processes(goal_id)
    {
        for proc_rec in procs {
            if cleanup_process_worktree(repo_root, &proc_rec.process_id) {
                removed += 1;
            }
        }
    }
    let runtime_dir = repo_root.join(".lockbay/runtime").join(goal_id.as_str());
    if runtime_dir.is_dir() {
        let _ = fs::remove_dir_all(&runtime_dir);
    }
    removed
}

pub(super) fn collect_proc_worktree_ids(repo_root: &Path) -> BTreeSet<ProcessId> {
    let mut ids = BTreeSet::new();
    let wt_root = repo_root.join(".lockbay/worktrees");
    if let Ok(entries) = fs::read_dir(&wt_root) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("proc-")
                && let Ok(pid) = name.parse::<ProcessId>()
            {
                ids.insert(pid);
            }
        }
    }
    let env_links = repo_root.join(".lockbay/env-links");
    if let Ok(entries) = fs::read_dir(&env_links) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(stem) = name.strip_suffix(".json")
                && stem.starts_with("proc-")
                && let Ok(pid) = stem.parse::<ProcessId>()
            {
                ids.insert(pid);
            }
        }
    }
    if repo_root.join(".git").exists() {
        let refs = run_git_stdout(
            repo_root,
            &[
                "for-each-ref",
                "--format=%(refname:short)",
                "refs/heads/lockbay/proc-*",
            ],
        );
        for line in refs.lines().map(str::trim) {
            if let Some(raw) = line.strip_prefix("lockbay/")
                && let Ok(pid) = raw.parse::<ProcessId>()
            {
                ids.insert(pid);
            }
        }
    }
    ids
}

pub(super) fn is_expired(updated_at: &str, ttl: Duration) -> bool {
    if ttl.is_zero() {
        return true;
    }
    let Ok(ts) = DateTime::parse_from_rfc3339(updated_at) else {
        return true;
    };
    let Ok(ttl_chrono) = chrono::Duration::from_std(ttl) else {
        return false;
    };
    Utc::now().signed_duration_since(ts.with_timezone(&Utc)) >= ttl_chrono
}
