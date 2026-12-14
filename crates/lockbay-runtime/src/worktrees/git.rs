use crate::{
    artifacts::{ArtifactError as E, Result},
    git_exec::{self, GitPolicy},
};
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::{Command, Output},
    time::Duration,
};

const READ_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(120);
const OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
const STDERR_LIMIT: usize = 64 * 1024;
const DIFF_LIMIT: usize = 2 * 1024 * 1024 + 64 * 1024;

fn command<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Command {
    let mut c = Command::new("git");
    // Repository configuration must not turn inspection, checkout or merging into a hook invocation.
    c.args([
        "-c",
        "core.quotepath=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.fsmonitor=false",
    ]);
    c.env_clear()
        .envs(crate::child_env::inherited())
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1");
    c.args(args);
    c
}

fn timeout_for<S: AsRef<OsStr>>(args: &[S]) -> Duration {
    let mut i = 0;
    while i < args.len() {
        let Some(arg) = args[i].as_ref().to_str() else {
            return WRITE_TIMEOUT;
        };
        if arg == "-c" {
            i += 2;
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        let next = args.get(i + 1).and_then(|s| s.as_ref().to_str());
        return match (arg, next) {
            (
                "rev-parse" | "symbolic-ref" | "show-ref" | "merge-base" | "for-each-ref"
                | "status" | "ls-files" | "ls-tree" | "rev-list" | "config" | "diff",
                _,
            )
            | ("worktree", Some("list")) => READ_TIMEOUT,
            _ => WRITE_TIMEOUT,
        };
    }
    WRITE_TIMEOUT
}

pub(super) fn run<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Result<Output> {
    let mut c = command(cwd, args);
    let policy = GitPolicy {
        timeout: timeout_for(args),
        stdout_limit: OUTPUT_LIMIT,
        stderr_limit: STDERR_LIMIT,
        truncate_stdout: false,
        cancel: Some(git_exec::shutdown_flag()),
    };
    git_exec::run(&mut c, policy).map_err(Into::into)
}

pub(super) fn run_diff<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Result<Output> {
    let mut c = command(cwd, args);
    let policy = GitPolicy {
        timeout: WRITE_TIMEOUT,
        stdout_limit: DIFF_LIMIT,
        stderr_limit: STDERR_LIMIT,
        truncate_stdout: true,
        cancel: Some(git_exec::shutdown_flag()),
    };
    git_exec::run(&mut c, policy).map_err(Into::into)
}

pub(super) fn text<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Result<String> {
    let out = run(cwd, args)?;
    if !out.status.success() {
        return Err(E::Git(String::from_utf8_lossy(&out.stderr).trim().into()));
    }
    String::from_utf8(out.stdout).map_err(|_| E::Invalid("Git returned non-UTF-8 paths".into()))
}

pub(super) fn common(repo: &Path) -> Result<PathBuf> {
    let raw = text(
        repo,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    Ok(dunce::canonicalize(raw.trim_end_matches(['\r', '\n']))?)
}

pub(super) fn oid(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub(super) fn checked_oid(repo: &Path, rev: &str) -> Result<String> {
    let out = text(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{rev}^{{commit}}"),
        ],
    )?;
    let value = out.trim();
    if !oid(value) {
        return Err(E::Conflict("Invalid commit identity".into()));
    }
    Ok(value.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_read_and_mutation_timeouts() {
        assert_eq!(timeout_for(&["rev-parse", "HEAD"]), READ_TIMEOUT);
        assert_eq!(
            timeout_for(&["worktree", "list", "--porcelain"]),
            READ_TIMEOUT
        );
        assert_eq!(timeout_for(&["worktree", "add", "/tmp/x"]), WRITE_TIMEOUT);
        assert_eq!(
            timeout_for(&["worktree", "remove", "--force", "/tmp/x"]),
            WRITE_TIMEOUT
        );
        assert_eq!(
            timeout_for(&["--literal-pathspecs", "reset", "-q", "HEAD"]),
            WRITE_TIMEOUT
        );
        assert_eq!(
            timeout_for(&["-c", "user.name=Lockbay", "commit", "-m", "x"]),
            WRITE_TIMEOUT
        );
        assert_eq!(
            timeout_for(&["update-ref", "refs/heads/x", "abc"]),
            WRITE_TIMEOUT
        );
    }
}
