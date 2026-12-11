use crate::artifacts::{ArtifactError as E, Result};
use std::{
    path::{Path, PathBuf},
    process::{Command, Output},
};

pub(super) fn run<S: AsRef<std::ffi::OsStr>>(cwd: &Path, args: &[S]) -> Result<Output> {
    let mut c = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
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
    c.current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1");
    for key in [
        "GIT_DIR",
        "GIT_INDEX_FILE",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_NAMESPACE",
    ] {
        c.env_remove(key);
    }
    Ok(c.args(args).output()?)
}

pub(super) fn text<S: AsRef<std::ffi::OsStr>>(cwd: &Path, args: &[S]) -> Result<String> {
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
