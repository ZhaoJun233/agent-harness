use super::{
    command_inspect::is_known_executable,
    model::split_command,
    paths::{CanonicalReadOnlyPath, PathScope},
    policy_gate::{GateDecision, PolicyContext, PolicyGate},
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    child_env,
    discovery::find_executable,
    git_exec::{self, GitExecError, GitPolicy},
};
use lockbay_core::{CapMask, IsolationMode, PermissionMode, ProcessKind};
use lockbay_store::GoalRecord;
use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

pub(super) const MAX_VERIFY_BYTES: usize = 16 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS: u64 = 30_000;

pub(super) fn truncate_utf8(raw: String, max_bytes: usize) -> (String, bool) {
    if raw.len() <= max_bytes {
        return (raw, false);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (raw[..end].to_owned(), true)
}

fn verify_timeout() -> Duration {
    let ms = env::var("LOCKBAY_VERIFY_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_VERIFY_TIMEOUT_MS)
        .clamp(100, 120_000);
    Duration::from_millis(ms)
}

fn build_verify_gate(
    repo_root: &Path,
    verify_dir: &Path,
    reference_dirs: &[String],
) -> Result<PolicyGate> {
    let mut ro_dirs = Vec::with_capacity(reference_dirs.len());
    for raw in reference_dirs {
        let resolved = CanonicalReadOnlyPath::resolve(Path::new(raw), repo_root)
            .map_err(|err| E::Invalid(err.to_string()))?;
        ro_dirs.push(resolved);
    }
    let scope = PathScope::new(verify_dir, ro_dirs).map_err(|err| E::Invalid(err.to_string()))?;
    PolicyGate::new(PolicyContext {
        kind: ProcessKind::Reviewer,
        cap_mask: CapMask::for_kind(ProcessKind::Reviewer),
        permission_mode: PermissionMode::Auto,
        isolation_mode: IsolationMode::SharedReadOnly,
        scope,
    })
    .map_err(|err| E::Invalid(err.to_string()))
}

fn resolve_verify_exe(verify_dir: &Path, first: &str) -> Result<PathBuf> {
    let candidate = Path::new(first);
    if candidate.is_absolute() || candidate.components().count() > 1 {
        let canon_dir = dunce::canonicalize(verify_dir)?;
        let raw_target = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            verify_dir.join(candidate)
        };
        let canon_exe = dunce::canonicalize(&raw_target)
            .map_err(|_| E::Invalid(format!("verify_cmd executable not found: {first}")))?;
        if !canon_exe.is_file() {
            return Err(E::Invalid(format!(
                "verify_cmd executable is not a file: {first}"
            )));
        }
        if canon_exe.starts_with(&canon_dir) || is_known_executable(candidate, &canon_exe) {
            return Ok(canon_exe);
        }
        return Err(E::Forbidden(format!(
            "verify_cmd executable escapes workspace sandbox: {first}"
        )));
    }
    find_executable(first)
        .ok_or_else(|| E::Invalid(format!("verify_cmd executable not found: {first}")))
}

/// 在只读 Reviewer 策略与路径沙箱下受控执行 `verify_cmd`：带超时、进程树强杀与流式输出上限。
pub(super) fn execute_verify_cmd(
    repo_root: &Path,
    verify_dir: &Path,
    goal: &GoalRecord,
    cmd_raw: &str,
) -> Result<(i32, String, bool)> {
    execute_verify_cmd_bounded(
        repo_root,
        verify_dir,
        &goal.reference_dirs,
        cmd_raw,
        verify_timeout(),
    )
}

pub(super) fn execute_verify_cmd_bounded(
    repo_root: &Path,
    verify_dir: &Path,
    reference_dirs: &[String],
    cmd_raw: &str,
    timeout: Duration,
) -> Result<(i32, String, bool)> {
    let trimmed = cmd_raw.trim();
    if trimmed.is_empty() {
        return Err(E::Invalid("verify_cmd must be non-empty".into()));
    }
    let gate = build_verify_gate(repo_root, verify_dir, reference_dirs)?;
    match gate.evaluate_command(trimmed, verify_dir) {
        GateDecision::Allow => {}
        GateDecision::Blocked { reason } | GateDecision::RequiresApproval { reason, .. } => {
            return Err(E::Forbidden(format!("verify_cmd rejected: {reason}")));
        }
    }
    let words = split_command(trimmed)?;
    let (first, rest) = words
        .split_first()
        .ok_or_else(|| E::Invalid("verify_cmd is empty".into()))?;
    let exe = resolve_verify_exe(verify_dir, first)?;

    let mut cmd = Command::new(exe);
    cmd.args(rest)
        .current_dir(verify_dir)
        .env_clear()
        .envs(child_env::inherited());
    let stream_limit = MAX_VERIFY_BYTES + 1;
    let out = git_exec::run(
        &mut cmd,
        GitPolicy {
            timeout,
            stdout_limit: stream_limit,
            stderr_limit: stream_limit,
            truncate_stdout: true,
            cancel: Some(git_exec::shutdown_flag()),
        },
    )
    .map_err(|err| match err {
        GitExecError::Timeout(d) => {
            E::Conflict(format!("verify_cmd timed out after {}ms", d.as_millis()))
        }
        GitExecError::Cancelled => E::Cancelled,
        GitExecError::OutputLimit => E::Conflict("verify_cmd output exceeded limit".into()),
        GitExecError::Io(e) => E::Io(e),
    })?;

    let stream_overflow =
        out.stdout.len() > MAX_VERIFY_BYTES || out.stderr.len() > MAX_VERIFY_BYTES;
    let code = out.status.code().unwrap_or(-1);
    let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
    if !out.stderr.is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&String::from_utf8_lossy(&out.stderr));
    }
    let (bounded, post_trunc) = truncate_utf8(combined, MAX_VERIFY_BYTES);
    Ok((code, bounded, stream_overflow || post_trunc))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn python_bin() -> String {
        for bin in ["python", "python3"] {
            if find_executable(bin).is_some() {
                return bin.into();
            }
        }
        panic!("python executable required for verify_cmd tests");
    }

    #[test]
    fn verify_cmd_blocks_escape_exe_reference_dir_write_and_approval_cmds() {
        let temp = tempdir().ok();
        let Some(temp) = temp else {
            panic!("tempdir failed");
        };
        let repo = temp.path().join("repo");
        let ref_dir = temp.path().join("refs");
        let outside = temp.path().join("outside_tool.cmd");
        let _ = fs::create_dir_all(&repo);
        let _ = fs::create_dir_all(&ref_dir);
        let _ = fs::write(&outside, "@echo off\n");
        let _ = fs::write(ref_dir.join("spec.txt"), "keep");
        let refs = vec![ref_dir.to_string_lossy().into_owned()];

        let esc = format!("\"{}\"", outside.to_string_lossy().replace('\\', "/"));
        let res = execute_verify_cmd_bounded(&repo, &repo, &refs, &esc, Duration::from_secs(5));
        assert!(
            matches!(res, Err(E::Forbidden(_))),
            "escape exe must fail: {res:?}"
        );

        let rel_esc = "../outside_tool.cmd";
        let res = execute_verify_cmd_bounded(&repo, &repo, &refs, rel_esc, Duration::from_secs(5));
        assert!(
            matches!(res, Err(E::Forbidden(_))),
            "rel escape must fail: {res:?}"
        );

        let rm_ref = format!(
            "rm \"{}\"",
            ref_dir
                .join("spec.txt")
                .to_string_lossy()
                .replace('\\', "/")
        );
        let res = execute_verify_cmd_bounded(&repo, &repo, &refs, &rm_ref, Duration::from_secs(5));
        assert!(
            matches!(res, Err(E::Forbidden(_))),
            "ref_dir write must fail: {res:?}"
        );

        let push = "git push origin main";
        let res = execute_verify_cmd_bounded(&repo, &repo, &refs, push, Duration::from_secs(5));
        assert!(
            matches!(res, Err(E::Forbidden(_))),
            "approval cmd must fail: {res:?}"
        );

        let chained = "python -c \"import os; os.system('id')\"";
        let res = execute_verify_cmd_bounded(&repo, &repo, &refs, chained, Duration::from_secs(5));
        assert!(
            matches!(res, Err(E::Forbidden(_))),
            "shell metachars must fail: {res:?}"
        );
    }

    #[test]
    fn verify_cmd_enforces_timeout_and_streaming_truncation() {
        let py = python_bin();
        let temp = tempdir().ok();
        let Some(temp) = temp else {
            panic!("tempdir failed");
        };
        let repo = temp.path().join("repo");
        let _ = fs::create_dir_all(&repo);
        let _ = fs::write(repo.join("slow.py"), "import time\ntime.sleep(15)\n");
        let _ = fs::write(
            repo.join("loud.py"),
            "import sys\nsys.stdout.write('A' * 65536)\n",
        );

        let slow = format!("{py} slow.py");
        let res = execute_verify_cmd_bounded(&repo, &repo, &[], &slow, Duration::from_millis(250));
        assert!(
            matches!(res, Err(E::Conflict(_))),
            "slow cmd must timeout: {res:?}"
        );

        let loud = format!("{py} loud.py");
        let res = execute_verify_cmd_bounded(&repo, &repo, &[], &loud, Duration::from_secs(10));
        let Ok((code, out, truncated)) = res else {
            panic!("loud cmd should succeed with truncation: {res:?}");
        };
        assert_eq!(code, 0);
        assert!(truncated, "oversized output must set verify_truncated=true");
        assert_eq!(out.len(), MAX_VERIFY_BYTES);
    }
}
