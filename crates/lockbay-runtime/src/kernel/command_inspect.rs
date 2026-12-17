use std::path::Path;

pub(super) fn extract_path_token(raw: &str) -> &str {
    let mut t = raw.trim_start_matches(['@', '>', '<']);
    if let Some((_, val)) = t.split_once('=') {
        t = val.trim_start_matches('@');
    }
    if let Some(val) = t.strip_prefix("file://") {
        t = val;
    }
    if t.starts_with('-')
        && t.as_bytes().get(1).is_some_and(u8::is_ascii_alphabetic)
        && t.get(2..).is_some_and(|r| {
            r.starts_with(['.', '/', '~', '\\']) || r.as_bytes().get(1) == Some(&b':')
        })
    {
        t = &t[2..];
    }
    t
}

pub(super) fn is_windows_flag(token: &str) -> bool {
    cfg!(windows)
        && token.len() == 2
        && token.starts_with('/')
        && token.as_bytes()[1].is_ascii_alphabetic()
}

pub(super) fn looks_like_path(token: &str) -> bool {
    token.contains(['/', '\\']) || token == ".." || token.as_bytes().get(1) == Some(&b':')
}

pub(super) fn is_known_executable(raw: &Path, real: &Path) -> bool {
    raw.is_absolute()
        && raw
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(crate::discovery::find_executable)
            .and_then(|p| dunce::canonicalize(p).ok())
            .as_deref()
            == Some(real)
}

fn git_subcommand(args: &[String]) -> Option<&str> {
    let mut it = args.iter();
    loop {
        let token = it.next()?.as_str();
        match token {
            "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--super-prefix" => {
                it.next();
            }
            "--" => return it.next().map(String::as_str),
            s if s.starts_with('-') => {}
            s => return Some(s),
        }
    }
}

pub(super) fn is_mutating_command(words: &[String]) -> bool {
    let Some(first) = words.first() else {
        return false;
    };
    if words
        .iter()
        .any(|w| w.contains('>') || w.starts_with("tee") || w == "<")
    {
        return true;
    }
    let head = Path::new(first)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(first)
        .to_ascii_lowercase();
    let base = head.strip_suffix(".exe").unwrap_or(&head);
    if matches!(
        base,
        "rm" | "rmdir"
            | "rd"
            | "del"
            | "erase"
            | "mv"
            | "move"
            | "cp"
            | "copy"
            | "mkdir"
            | "md"
            | "touch"
            | "chmod"
            | "chown"
            | "truncate"
            | "tee"
            | "ln"
            | "patch"
            | "install"
            | "remove-item"
            | "new-item"
            | "set-content"
            | "add-content"
    ) {
        return true;
    }
    if base == "sed" {
        return words
            .iter()
            .skip(1)
            .any(|a| a == "-i" || a.starts_with("-i"));
    }
    if base == "git" {
        return matches!(
            git_subcommand(&words[1..]),
            Some(
                "add"
                    | "commit"
                    | "checkout"
                    | "switch"
                    | "merge"
                    | "rebase"
                    | "cherry-pick"
                    | "revert"
                    | "apply"
                    | "am"
                    | "stash"
                    | "rm"
                    | "mv"
                    | "restore"
                    | "init"
                    | "clone"
                    | "reset"
                    | "clean"
                    | "push"
            )
        );
    }
    false
}
