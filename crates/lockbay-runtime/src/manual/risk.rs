use lockbay_core::{CommandRisk, review_command};
use std::path::{Path, PathBuf};

pub(super) enum Risk {
    Safe,
    Blocked,
    Ask(&'static str, String),
}
pub(super) const BLOCKED: &str = "Blocked catastrophic system command";

fn physical(p: &Path) -> Option<PathBuf> {
    let mut ancestor = p;
    let mut tail = Vec::new();
    loop {
        match dunce::canonicalize(ancestor) {
            Ok(mut v) => {
                v.extend(tail.into_iter().rev());
                return Some(v);
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    && ancestor
                        .symlink_metadata()
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                tail.push(ancestor.file_name()?);
                ancestor = ancestor.parent()?;
            }
            Err(_) => return None,
        }
    }
}
pub(super) fn evaluate(text: &str, cwd: &Path, root: &Path) -> Risk {
    let words = match review_command(text) {
        CommandRisk::Blocked => return Risk::Blocked,
        CommandRisk::Approval(action, why) => return Risk::Ask(action, why.into()),
        CommandRisk::Inspect(words) => words,
    };
    let outside = || {
        Risk::Ask(
            "outside_workspace",
            format!(
                "Command accesses path outside active sandbox: {}",
                root.display()
            ),
        )
    };
    let Some(base) = physical(root) else {
        return outside();
    };
    if physical(cwd).is_none_or(|p| !p.starts_with(&base)) {
        return outside();
    }
    for (i, s) in words.iter().enumerate() {
        let mut t = s.trim_start_matches('@');
        if let Some((_, v)) = t.split_once('=') {
            t = v.trim_start_matches('@');
        }
        if let Some(v) = t.strip_prefix("file://") {
            t = v;
        }
        if t.starts_with('-')
            && t.as_bytes().get(1).is_some_and(u8::is_ascii_alphabetic)
            && t.get(2..).is_some_and(|r| {
                r.starts_with(['.', '/', '~', '\\']) || r.as_bytes().get(1) == Some(&b':')
            })
        {
            t = &t[2..]
        }
        if t.starts_with(['~', '\\']) || t.starts_with("//") {
            return outside();
        }
        if t.as_bytes().get(1) == Some(&b':')
            && !t.get(2..).is_some_and(|s| s.starts_with(['/', '\\']))
        {
            return outside();
        }
        if t == "/dev/null"
            || cfg!(windows)
                && t.len() == 2
                && t.starts_with('/')
                && t.as_bytes()[1].is_ascii_alphabetic()
        {
            continue;
        }
        if t.contains(['/', '\\']) || t == ".." || t.as_bytes().get(1) == Some(&b':') {
            let p = Path::new(t);
            let Some(real) = physical(&cwd.join(p)) else {
                return outside();
            };
            if i == 0
                && p.is_absolute()
                && p.file_name()
                    .and_then(|s| s.to_str())
                    .and_then(crate::discovery::find_executable)
                    .and_then(|p| dunce::canonicalize(p).ok())
                    .as_ref()
                    == Some(&real)
            {
                continue;
            }
            if !real.starts_with(&base) {
                return outside();
            }
        }
    }
    Risk::Safe
}
