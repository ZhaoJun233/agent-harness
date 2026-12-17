use super::win_cmd::has_control;
use crate::artifacts::{ArtifactError as E, Result};

const RESERVED_ENV_KEYS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "NODEFAULTCURRENTDIRECTORYINEXEPATH",
    "LOCKBAY_TOKEN",
    "LOCKBAY_PROC_TOKEN",
    "LOCKBAY_API_URL",
    "HARNESS_API_URL",
    "LOCKBAY_CLIENT_HEADER",
    "HARNESS_CLIENT_HEADER",
    "LOCKBAY_WORKSPACE_ID",
    "HARNESS_WORKSPACE_ID",
    "LOCKBAY_GOAL_ID",
    "LOCKBAY_PROCESS_ID",
    "LOCKBAY_PARENT_PROCESS_ID",
    "LOCKBAY_PROCESS_KIND",
    "LOCKBAY_MODEL_NAME",
    "LOCKBAY_REASONING_EFFORT",
    "LOCKBAY_SKILLS_INDEX",
];

use std::{
    collections::BTreeMap,
    env,
    ffi::OsString,
    path::{Component, Path, PathBuf},
};

fn path_entry_key(env: &BTreeMap<OsString, OsString>) -> OsString {
    env.keys()
        .find(|k| k.to_str().is_some_and(|s| s.eq_ignore_ascii_case("PATH")))
        .cloned()
        .unwrap_or_else(|| OsString::from("PATH"))
}

fn normalized_key(path: &Path) -> Option<String> {
    if !path.is_absolute() {
        return None;
    }
    if path
        .components()
        .any(|c| matches!(c, Component::CurDir | Component::ParentDir))
    {
        return None;
    }
    let raw = path.to_str()?;
    if cfg!(windows) {
        let norm = raw
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        Some(norm)
    } else {
        Some(raw.trim_end_matches('/').to_owned())
    }
}

fn same_path_entry(a: &Path, b: &Path) -> bool {
    normalized_key(a).is_some_and(|ka| normalized_key(b).is_some_and(|kb| ka == kb))
}

/// Filter PATH to absolute local entries only and merge the trusted dir first (process-local copy).
pub(crate) fn merge_path_entry(env: &mut BTreeMap<OsString, OsString>, dir: &Path) {
    let key = path_entry_key(env);
    let existing = env.get(&key).cloned().unwrap_or_default();
    let entries: Vec<PathBuf> = env::split_paths(&existing)
        .filter(|p| normalized_key(p).is_some())
        .collect();
    let mut merged = Vec::with_capacity(entries.len() + 1);
    let target = normalized_key(dir);
    if target.is_some() {
        merged.push(dir.to_path_buf());
    }
    for entry in entries {
        if merged.iter().any(|seen| same_path_entry(seen, &entry)) {
            continue;
        }
        merged.push(entry);
    }
    if let Ok(joined) = env::join_paths(merged) {
        env.insert(key, joined);
    }
}

fn sanitize_path_env(env: &mut BTreeMap<OsString, OsString>) {
    let key = path_entry_key(env);
    let Some(existing) = env.get(&key).cloned() else {
        return;
    };
    let entries: Vec<PathBuf> = env::split_paths(&existing)
        .filter(|p| normalized_key(p).is_some())
        .collect();
    if let Ok(joined) = env::join_paths(entries) {
        env.insert(key, joined);
    }
}

pub(super) fn resolve_sibling_dir(exe: &Path) -> Option<PathBuf> {
    if !exe.is_absolute()
        || exe
            .components()
            .any(|c| matches!(c, Component::CurDir | Component::ParentDir))
    {
        return None;
    }
    let canon_exe = dunce::canonicalize(exe).ok()?;
    let dir = canon_exe.parent()?.to_path_buf();
    let name = if cfg!(windows) {
        "lockbay.exe"
    } else {
        "lockbay"
    };
    let candidate = dir.join(name);
    let meta = std::fs::symlink_metadata(&candidate).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let canon_candidate = dunce::canonicalize(&candidate).ok()?;
    (canon_candidate.parent()? == dir).then_some(dir)
}

/// Resolve trusted sibling dir; also reports whether a sibling CLI is available.
pub(crate) fn same_package_dir() -> Option<PathBuf> {
    env::current_exe()
        .ok()
        .and_then(|exe| resolve_sibling_dir(&exe))
}

pub(crate) fn is_same_package_cli_available() -> bool {
    same_package_dir().is_some()
}

/// Inject the trusted sibling `lockbay[.exe]` directory into a process-local PATH copy only.
/// Returns false when no trusted sibling exists, in which case PATH still drops relative entries.
pub(crate) fn inject_same_package_path(env: &mut BTreeMap<OsString, OsString>) -> bool {
    sanitize_path_env(env);
    if let Some(dir) = same_package_dir() {
        merge_path_entry(env, &dir);
        return true;
    }
    false
}

pub(crate) fn validate_extra_env(extra: &[(String, String)]) -> Result<()> {
    for (key, _) in extra {
        let trimmed = key.trim();
        if trimmed.is_empty() || trimmed.contains(['=', '\0']) || has_control(trimmed) {
            return Err(E::Invalid("Invalid extra_env key".into()));
        }
        if RESERVED_ENV_KEYS
            .iter()
            .any(|reserved| reserved.eq_ignore_ascii_case(trimmed))
        {
            return Err(E::Forbidden(format!(
                "extra_env cannot override reserved key '{trimmed}'"
            )));
        }
    }
    Ok(())
}

pub(crate) fn apply_extra_env(env: &mut BTreeMap<OsString, OsString>, extra: &[(String, String)]) {
    for (key, value) in extra {
        let collides = env.keys().any(|k| {
            k.to_str()
                .is_some_and(|existing| existing.eq_ignore_ascii_case(key))
        });
        if !collides {
            env.insert(OsString::from(key), OsString::from(value));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn path_merge_is_process_local_deduplicated_and_case_insensitive_on_windows() {
        let mut env_map = BTreeMap::new();
        let prior = if cfg!(windows) {
            "C:\\Existing\\Bin;relative;.;C:/Existing/bin/;C:\\Tools\\Lockbay\\;c:\\existing\\bin\\"
        } else {
            "/existing/bin:relative:.:/existing/bin/::/tools/lockbay/"
        };
        env_map.insert(OsString::from("Path"), OsString::from(prior));
        let target = if cfg!(windows) {
            Path::new("c:\\tools\\lockbay")
        } else {
            Path::new("/tools/lockbay")
        };
        merge_path_entry(&mut env_map, target);
        let joined = env_map
            .get(&OsString::from("Path"))
            .cloned()
            .unwrap_or_default();
        let parts: Vec<PathBuf> = env::split_paths(&joined).collect();
        assert_eq!(
            parts.len(),
            2,
            "relative/duplicate entries removed: {parts:?}"
        );
        if cfg!(windows) {
            let first = parts
                .first()
                .map(|p| p.to_string_lossy().to_ascii_lowercase());
            assert_eq!(first.as_deref(), Some("c:\\tools\\lockbay"));
        } else {
            assert_eq!(parts.first().map(PathBuf::as_path), Some(target));
        }
        let new_dir = if cfg!(windows) {
            Path::new("C:\\Trusted\\Bin")
        } else {
            Path::new("/trusted/bin")
        };
        merge_path_entry(&mut env_map, new_dir);
        let joined = env_map
            .get(&OsString::from("Path"))
            .cloned()
            .unwrap_or_default();
        let parts: Vec<PathBuf> = env::split_paths(&joined).collect();
        assert_eq!(
            parts.len(),
            3,
            "no duplicate entries after merge: {parts:?}"
        );
        assert_eq!(parts.first().map(PathBuf::as_path), Some(new_dir));
    }

    #[test]
    fn extra_env_cannot_override_reserved_or_existing_process_keys() {
        assert!(validate_extra_env(&[("LOCKBAY_PROC_TOKEN".into(), "x".into())]).is_err());
        assert!(validate_extra_env(&[("path".into(), "x".into())]).is_err());
        assert!(
            validate_extra_env(&[("NoDefaultCurrentDirectoryInExePath".into(), "0".into())])
                .is_err()
        );
        assert!(validate_extra_env(&[("LOCKBAY_CONTEXT_MODE".into(), "fresh".into())]).is_ok());
        assert!(validate_extra_env(&[("BAD=KEY".into(), "x".into())]).is_err());
        let mut env_map = BTreeMap::new();
        env_map.insert(OsString::from("Path"), OsString::from("/bin"));
        env_map.insert(OsString::from("LOCKBAY_PROC_TOKEN"), OsString::from("orig"));
        apply_extra_env(
            &mut env_map,
            &[
                ("PATH".into(), "/evil".into()),
                ("LOCKBAY_PROC_TOKEN".into(), "evil".into()),
                ("LOCKBAY_CONTEXT_MODE".into(), "fresh".into()),
            ],
        );
        assert_eq!(
            env_map
                .get(&OsString::from("Path"))
                .and_then(|v| v.to_str()),
            Some("/bin")
        );
        assert_eq!(
            env_map
                .get(&OsString::from("LOCKBAY_PROC_TOKEN"))
                .and_then(|v| v.to_str()),
            Some("orig")
        );
        assert_eq!(
            env_map
                .get(&OsString::from("LOCKBAY_CONTEXT_MODE"))
                .and_then(|v| v.to_str()),
            Some("fresh")
        );
    }
}
