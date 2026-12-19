use crate::kernel::model::split_command;
use std::{
    env,
    path::{Component, Path, PathBuf},
};

const TRUST_ENV: &str = "LOCKBAY_TRUSTED_CUSTOM_SCRIPTS";
const SAFE_FLAGS: &[&str] = &["-u", "-X", "-B", "-I", "-E", "-s", "--version"];
const INTERPRETERS: &[&str] = &[
    "python",
    "python3",
    "py",
    "cmd",
    "powershell",
    "pwsh",
    "sh",
    "bash",
];

fn canonical_file(raw: &str) -> Option<PathBuf> {
    let canon = dunce::canonicalize(Path::new(raw)).ok()?;
    canon.is_file().then_some(canon)
}

fn resolve_arg_token(raw: &str) -> Option<PathBuf> {
    let path = Path::new(raw);
    if path.is_absolute() {
        // A dangling symlink is not a new output file.
        match path.symlink_metadata() {
            Ok(_) => return dunce::canonicalize(path).ok(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    } else if path.exists() {
        return dunce::canonicalize(path).ok();
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty())?;
    let name = path.file_name()?;
    Some(dunce::canonicalize(parent).ok()?.join(name))
}

fn looks_like_entry(token: &str) -> bool {
    token.contains('/')
        || token.contains('\\')
        || token.ends_with(".py")
        || token.ends_with(".cmd")
        || token.ends_with(".bat")
        || token.ends_with(".exe")
}

/// Explicit trusted test-fixture contract: derived custom scripts run only when their exact
/// canonical script entry is allow-listed by the operator. Production launches have no
/// allow-list and fail closed; Root's own custom_cmd trust is never inherited.
pub(crate) fn is_trusted_derived_custom_script(custom_cmd: &str) -> bool {
    let Some(raw_list) = env::var_os(TRUST_ENV) else {
        return false;
    };
    let allowed: Vec<PathBuf> = env::split_paths(&raw_list)
        .filter_map(|p| canonical_file(&p.to_string_lossy()))
        .collect();
    trusted_with_allowed(custom_cmd, &allowed)
}

fn trusted_with_allowed(custom_cmd: &str, allowed: &[PathBuf]) -> bool {
    if allowed.is_empty() {
        return false;
    }
    let Ok(words) = split_command(custom_cmd) else {
        return false;
    };
    let Some(first) = words.first() else {
        return false;
    };
    let mut idx;
    if looks_like_entry(first) {
        let Some(resolved) = canonical_file(first) else {
            return false;
        };
        if !allowed.contains(&resolved) {
            return false;
        }
        idx = 1;
    } else {
        let base = first
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(first)
            .to_ascii_lowercase();
        let base = base.strip_suffix(".exe").unwrap_or(&base);
        if !INTERPRETERS.contains(&base) {
            return false;
        }
        idx = 1;
        while let Some(flag) = words.get(idx) {
            if !SAFE_FLAGS.contains(&flag.as_str()) {
                break;
            }
            idx += 1;
        }
        let Some(script) = words.get(idx) else {
            return false;
        };
        let Some(resolved) = canonical_file(script) else {
            return false;
        };
        if !allowed.contains(&resolved) {
            return false;
        }
        idx += 1;
    }
    for token in &words[idx..] {
        if token.is_empty() || token.bytes().any(|b| b == 0 || b == b'\n' || b == b'\r') {
            return false;
        }
        // Remaining arguments are data for the allow-listed script; forbid extra executable options
        // and files outside the fixture directory.
        if token.starts_with('-') && SAFE_FLAGS.contains(&token.as_str()) {
            continue;
        }
        if token.starts_with('-') || (cfg!(windows) && token.starts_with('/')) {
            return false;
        }
        // Unix absolute paths are data only when we can verify their location.
        if let Some(resolved) = resolve_arg_token(token) {
            let under_allowed = allowed
                .iter()
                .any(|a| a.parent().is_some_and(|dir| resolved.starts_with(dir)));
            if !under_allowed && !allowed.contains(&resolved) {
                return false;
            }
        } else if Path::new(token).is_absolute() {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_paths_outside_allowlist_and_interpreter_eval_flags() {
        assert!(!looks_like_entry("interactive"));
        assert!(looks_like_entry("a/b.py"));
        assert!(resolve_arg_token("..\\secret.txt").is_none());
        assert!(!is_trusted_derived_custom_script("python -c 'print(1)'"));
        let tmp = tempfile::tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let allowed_script = tmp.path().join("allowed.py");
        let other_script = tmp.path().join("other.py");
        let _ = std::fs::write(&allowed_script, "print(1)\n");
        let _ = std::fs::write(&other_script, "print(2)\n");
        let allowed =
            vec![dunce::canonicalize(&allowed_script).unwrap_or_else(|_| allowed_script.clone())];
        let py = if cfg!(windows) { "python" } else { "python3" };
        let cmd = format!(
            "{py} -u \"{}\" \"{}\" mode",
            allowed_script.to_string_lossy(),
            tmp.path().join("log.jsonl").to_string_lossy()
        );
        assert!(trusted_with_allowed(&cmd, &allowed), "{cmd}");
        let missing_parent = tmp.path().join("missing/log.jsonl");
        let unresolved = format!("{cmd} \"{}\"", missing_parent.display());
        assert!(!trusted_with_allowed(&unresolved, &allowed));
        assert!(!trusted_with_allowed(&format!("{cmd} /c"), &allowed));
        let other = format!("{py} -u \"{}\"", other_script.to_string_lossy());
        assert!(!trusted_with_allowed(&other, &allowed));
        let eval = format!("{py} -c \"print(1)\"");
        assert!(!trusted_with_allowed(&eval, &allowed));
        let outside = tmp
            .path()
            .parent()
            .map(|p| p.join("outside-secret.txt"))
            .unwrap_or_else(|| PathBuf::from("/etc/passwd"));
        let bad_arg = format!(
            "{py} -u \"{}\" \"{}\"",
            allowed_script.to_string_lossy(),
            outside.to_string_lossy()
        );
        assert!(!trusted_with_allowed(&bad_arg, &allowed));
    }
}
