use super::{
    Entry, Files, Listing, Preview,
    sandbox::{lines, mtime, nofollow, pinned_dir, target},
};
use crate::artifacts::{ArtifactError as E, Result};
use lockbay_core::{ConfinedRelPath, content_etag};
use std::{io::Read, path::Path};

const BYTES: u64 = 512 * 1024;
const LINES: usize = 5000;

fn language(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "py" => "python",
        "ts" => "typescript",
        "tsx" => "tsx",
        "js" => "javascript",
        "jsx" => "jsx",
        "json" => "json",
        "md" | "markdown" => "markdown",
        "css" => "css",
        "html" => "html",
        "rs" => "rust",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "sh" => "shell",
        "ps1" => "powershell",
        _ => "plaintext",
    }
}

pub(super) fn list(scope: &Files, path: &ConfinedRelPath) -> Result<Listing> {
    let t = target(scope, path, true)?;
    if !t.meta.is_dir() {
        return Err(E::Invalid(format!("Not a directory: {path}")));
    }
    let dir = pinned_dir(&scope.dir, &t.relative)?;
    let mut entries = Vec::new();
    for item in dir.entries()? {
        let name = item?
            .file_name()
            .into_string()
            .map_err(|_| E::Invalid("Invalid UTF-8 path".into()))?;
        let rel_path = if path.as_str().is_empty() {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        let ignored = matches!(
            name.as_str(),
            ".git"
                | ".harness"
                | ".lockbay"
                | "node_modules"
                | ".venv"
                | "__pycache__"
                | "dist"
                | "target"
        );
        let (is_dir, size, sensitive) = if matches!(name.as_str(), ".git" | ".harness" | ".lockbay")
        {
            let m = dir.symlink_metadata(&name)?;
            if m.is_symlink() {
                continue;
            }
            (m.is_dir(), m.len(), false)
        } else {
            let Ok(rel) = rel_path.parse() else { continue };
            let Ok(child) = target(scope, &rel, true) else {
                continue;
            };
            if child.linked && child.meta.is_dir() && child.sensitive {
                continue;
            }
            (child.meta.is_dir(), child.meta.len(), child.sensitive)
        };
        entries.push(Entry {
            name,
            rel_path,
            is_dir,
            size: if is_dir { 0 } else { size },
            is_sensitive: !is_dir && sensitive,
            is_ignored: ignored,
        });
        if entries.len() == 2000 {
            break;
        }
    }
    entries.sort_by_cached_key(|e| (e.is_ignored, !e.is_dir, e.name.to_lowercase()));
    let root_label = scope
        .worktree
        .as_ref()
        .map(|s| format!("harness/{s}"))
        .unwrap_or_else(|| {
            scope
                .root
                .file_name()
                .unwrap_or(scope.root.as_os_str())
                .to_string_lossy()
                .into()
        });
    Ok(Listing {
        root_label,
        worktree_id: scope.worktree.clone(),
        current_rel_path: path.to_string(),
        entries,
    })
}

pub(super) fn read(scope: &Files, path: &ConfinedRelPath) -> Result<Preview> {
    let t = target(scope, path, false)?;
    if !t.meta.is_file() {
        return Err(E::Invalid(format!("Not a regular file: {path}")));
    }
    let mut p = Preview {
        rel_path: path.to_string(),
        worktree_id: scope.worktree.clone(),
        size: t.meta.len(),
        line_count: 0,
        is_binary: false,
        redacted: t.sensitive,
        truncated: false,
        language_hint: language(&t.relative),
        content: None,
        etag: None,
        mtime_ns: Some(mtime(t.meta.modified()?)?),
        editable: false,
        readonly_reason: Some("sensitive"),
    };
    if t.sensitive {
        return Ok(p);
    }
    let dir = pinned_dir(&scope.dir, t.relative.parent().unwrap_or(Path::new("")))?;
    let f = dir
        .open_with(
            t.relative
                .file_name()
                .ok_or_else(|| E::Missing(format!("File not found: {path}")))?,
            &nofollow(),
        )?
        .into_std();
    let meta = f.metadata()?;
    if !meta.is_file() {
        return Err(E::Invalid(format!("Not a regular file: {path}")));
    }
    p.mtime_ns = Some(mtime(meta.modified()?)?);
    p.size = meta.len();
    let mut bytes = Vec::new();
    f.take(BYTES + 1).read_to_end(&mut bytes)?;
    let cut = bytes.len() > BYTES as usize;
    bytes.truncate(BYTES as usize);
    let text = match std::str::from_utf8(&bytes) {
        Ok(s) => Some(s),
        Err(e) if cut && e.error_len().is_none() => {
            std::str::from_utf8(&bytes[..e.valid_up_to()]).ok()
        }
        _ => None,
    };
    let Some(text) = text.filter(|s| !s.contains('\0')) else {
        p.is_binary = true;
        p.readonly_reason = Some("binary");
        return Ok(p);
    };
    let count = lines(text).count();
    p.line_count = count.min(LINES);
    p.truncated = cut || count > LINES;
    p.content = Some(if count > LINES {
        lines(text).take(LINES).collect::<Vec<_>>().join("\n")
    } else {
        text.into()
    });
    p.readonly_reason = if p.truncated {
        Some("truncated")
    } else if t.linked {
        Some("symlink")
    } else if scope.grafted(path) {
        Some("protected")
    } else {
        None
    };
    p.editable = p.readonly_reason.is_none();
    p.etag = (!p.truncated).then(|| content_etag(&bytes));
    Ok(p)
}
