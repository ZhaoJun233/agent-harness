use super::win_cmd;
use crate::{
    child_env,
    discovery::cli_presets,
    git_exec::{self, GitPolicy},
};
use std::{
    collections::HashMap,
    path::Path,
    process::{Command, Stdio},
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime},
};

struct CachedVersion {
    mtime: Option<SystemTime>,
    len: u64,
    value: Option<String>,
}

static VERSION_CACHE: LazyLock<Mutex<HashMap<String, CachedVersion>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Probe and cache `provider --version` for a verified native provider CLI.
/// Unknown, missing, non-UTF8 or failing probes return None so capability checks fail closed.
pub(crate) fn probe_provider_version(preset_id: &str) -> Option<String> {
    if !matches!(preset_id, "claude" | "codex" | "gemini") {
        return None;
    }
    let path = cli_presets()
        .into_iter()
        .find(|p| p.preset_id == preset_id)
        .and_then(|p| p.resolved_path)
        .map(std::path::PathBuf::from)?;
    let key = path.to_string_lossy().into_owned();
    let meta = std::fs::metadata(&path).ok()?;
    let mtime = meta.modified().ok();
    let len = meta.len();
    if let Some(hit) = VERSION_CACHE
        .lock()
        .ok()
        .and_then(|guard| guard.get(&key).map(|c| (c.mtime, c.len, c.value.clone())))
        && hit.0 == mtime
        && hit.1 == len
    {
        return hit.2;
    }
    let value = run_version_probe(&path);
    if let Ok(mut guard) = VERSION_CACHE.lock() {
        guard.insert(
            key,
            CachedVersion {
                mtime,
                len,
                value: value.clone(),
            },
        );
    }
    value
}

fn run_version_probe(exe: &Path) -> Option<String> {
    let arg = ["--version".to_owned()];
    let spec = win_cmd::prepare_command(exe, &arg).ok()?;
    let mut cmd = Command::new(&spec.program);
    spec.apply_to(&mut cmd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .envs(child_env::inherited());
    let out = git_exec::run(
        &mut cmd,
        GitPolicy {
            timeout: Duration::from_secs(3),
            stdout_limit: 1024,
            stderr_limit: 1024,
            truncate_stdout: true,
            cancel: Some(git_exec::shutdown_flag()),
        },
    )
    .ok()?;
    if !out.status.success() {
        return None;
    }
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    if text.trim().is_empty() {
        text = String::from_utf8_lossy(&out.stderr).into_owned();
    }
    extract_version(&text)
}

fn extract_version(raw: &str) -> Option<String> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let token = line
        .split_whitespace()
        .map(|t| t.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-'))
        .find(|t| {
            t.chars().any(|c| c.is_ascii_digit())
                && t.chars().any(|c| c == '.')
                && t.chars().all(|c| c.is_ascii_graphic())
        })?;
    (token.len() <= 64).then(|| token.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_version_tokens_and_rejects_non_versions() {
        assert_eq!(
            extract_version("2.1.348 (Claude Code)\n").as_deref(),
            Some("2.1.348")
        );
        assert_eq!(
            extract_version("codex-cli 0.178.0\n").as_deref(),
            Some("0.178.0")
        );
        assert_eq!(extract_version("no digits here\n"), None);
        assert_eq!(extract_version("1.2.3.4.5"), Some("1.2.3.4.5".into()));
    }
}
