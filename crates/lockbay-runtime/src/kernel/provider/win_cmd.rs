#[cfg(windows)]
use super::batch::{is_batch_path, prepare_windows_batch};
use crate::artifacts::{ArtifactError as E, Result};
#[cfg(windows)]
use std::env;
use std::{
    path::{Path, PathBuf},
    process::Command,
};

pub(crate) struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub(super) raw_tail: Option<String>,
}

impl LaunchSpec {
    pub(crate) fn apply_to(&self, cmd: &mut Command) {
        apply_args(cmd, self);
    }
}

#[cfg(windows)]
fn apply_args(cmd: &mut Command, spec: &LaunchSpec) {
    use std::os::windows::process::CommandExt;
    match &spec.raw_tail {
        Some(tail) => {
            cmd.raw_arg(tail);
        }
        None => {
            cmd.args(&spec.args);
        }
    }
}

#[cfg(not(windows))]
fn apply_args(cmd: &mut Command, spec: &LaunchSpec) {
    let _ = &spec.raw_tail;
    cmd.args(&spec.args);
}

pub(super) fn has_control(raw: &str) -> bool {
    raw.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n')
}

/// Reject UNC/device paths and non-local Windows paths before any filesystem probe.
pub(super) fn reject_nonlocal_path_str(raw: &str) -> Result<()> {
    if raw.is_empty() {
        return Err(E::Invalid("empty executable path".into()));
    }
    if raw.starts_with("\\\\") || raw.starts_with("//") || raw.starts_with("\\??\\") {
        return Err(E::Forbidden(format!(
            "UNC or remote path is not allowed: {raw}"
        )));
    }
    #[cfg(windows)]
    {
        let bytes = raw.as_bytes();
        let local = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/');
        if !local {
            return Err(E::Forbidden(format!(
                "Non-local Windows path is not allowed: {raw}"
            )));
        }
    }
    Ok(())
}

/// Build an executable launch spec. Windows `.cmd`/`.bat` files only accept a fixed,
/// validated grammar: local ASCII absolute path (spaces allowed), positional known flags and values.
pub(crate) fn prepare_command(exe: &Path, args: &[String]) -> Result<LaunchSpec> {
    if args.iter().any(|a| has_control(a)) {
        return Err(E::Invalid(
            "process argument contains NUL or newline".into(),
        ));
    }
    let raw = exe
        .to_str()
        .ok_or_else(|| E::Invalid("Executable path has lossy encoding".into()))?;
    reject_nonlocal_path_str(raw)?;
    let exe =
        dunce::canonicalize(exe).map_err(|_| E::Invalid(format!("Executable not found: {raw}")))?;
    #[cfg(windows)]
    if is_batch_path(&exe) {
        return prepare_windows_batch(&exe, args);
    }
    let _ = &exe;
    Ok(LaunchSpec {
        program: exe,
        args: args.to_vec(),
        raw_tail: None,
    })
}

/// Windows launch resolution prefers native `.exe`/`.com` siblings, then validated `.cmd`/`.bat`.
pub(crate) fn resolve_provider_executable(path: &Path) -> Result<PathBuf> {
    let raw = path
        .to_str()
        .ok_or_else(|| E::Invalid("Executable path has lossy encoding".into()))?;
    reject_nonlocal_path_str(raw)?;
    #[cfg(not(windows))]
    {
        Ok(path.to_path_buf())
    }
    #[cfg(windows)]
    {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase());
        if matches!(ext.as_deref(), Some("exe" | "com")) {
            return Ok(path.to_path_buf());
        }
        if let (Some(stem), Some(dir)) = (path.file_stem().and_then(|s| s.to_str()), path.parent())
        {
            for ext in ["exe", "com", "cmd", "bat"] {
                let candidate = dir.join(format!("{stem}.{ext}"));
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
        if is_batch_path(path) {
            return Ok(path.to_path_buf());
        }
        if path.is_file() {
            return Err(E::Invalid(format!(
                "Unsupported Windows launcher (expected native executable or .cmd/.bat): {raw}"
            )));
        }
        Err(E::Invalid(format!("Executable not found: {raw}")))
    }
}

#[cfg(windows)]
pub(super) fn cmd_exe() -> Result<PathBuf> {
    env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map(|p| p.join("System32").join("cmd.exe"))
        .filter(|p| p.is_file())
        .ok_or_else(|| E::Invalid("System command processor unavailable".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::provider::env_path;

    #[test]
    fn rejects_unc_before_filesystem_probe_and_missing_sibling_degrades() {
        let temp = tempdir();
        let dir = temp.path();
        let unc = Path::new("\\\\fixture\\share\\tool.cmd");
        assert!(reject_nonlocal_path_str("\\\\fixture\\share\\tool.cmd").is_err());
        assert!(prepare_command(unc, &[]).is_err());
        assert!(resolve_provider_executable(unc).is_err());

        let script = dir.join("run.cmd");
        let _ = std::fs::write(&script, "@echo off\n");
        let exe = dir.join("run.exe");
        let _ = std::fs::write(&exe, "MZ");
        let resolved = resolve_provider_executable(&script).unwrap_or_else(|_| script.clone());
        #[cfg(windows)]
        assert_eq!(resolved, exe);
        #[cfg(not(windows))]
        assert_eq!(resolved, script);

        let name = if cfg!(windows) {
            "lockbay.exe"
        } else {
            "lockbay"
        };
        let sibling = dir.join(name);
        let _ = std::fs::write(&sibling, "MZ");
        let canon_dir = dunce::canonicalize(dir);
        assert_eq!(env_path::resolve_sibling_dir(&sibling), canon_dir.ok());
        assert_eq!(
            env_path::resolve_sibling_dir(Path::new("lockbayd.exe")),
            None
        );
    }

    fn tempdir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap_or_else(|e| panic!("tempdir failed: {e}"))
    }
}
