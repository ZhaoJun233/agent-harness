use super::{Browse, DirectoryEntry};
use crate::artifacts::{ArtifactError as E, Result};
use std::{
    collections::BinaryHeap,
    env, fs, io,
    path::{Component, Path, PathBuf},
};

const LIMIT: usize = 500;

fn unc(path: &Path) -> bool {
    let s = path.as_os_str().to_string_lossy();
    s.as_bytes()
        .get(..2)
        .is_some_and(|p| p.iter().all(|c| matches!(c, b'/' | b'\\')))
}

fn home(raw: &str) -> Option<PathBuf> {
    let path = Path::new(raw);
    let mut parts = path.components();
    let first = parts.next()?.as_os_str().to_str()?;
    let user = first.strip_prefix('~')?;
    let base = if user.is_empty() {
        env::home_dir()?
    } else {
        #[cfg(unix)]
        {
            nix::unistd::User::from_name(user).ok()??.dir
        }
        #[cfg(windows)]
        {
            let current = env::home_dir()?;
            let login = env::var_os("USERNAME")?;
            if current.file_name()? != login {
                return None;
            }
            current.parent()?.join(user)
        }
    };
    Some(base.join(parts.as_path()))
}

fn target(raw: &str) -> Result<PathBuf> {
    if raw.contains('\0') {
        return Err(E::Invalid("Invalid control character in path".into()));
    }
    let text = raw.trim();
    if unc(Path::new(text)) {
        return Err(E::Invalid("UNC network paths are not supported".into()));
    }
    if text.is_empty() {
        return env::home_dir().ok_or_else(|| E::Invalid("Home directory unavailable".into()));
    }
    #[cfg(windows)]
    if matches!(text.as_bytes(), [c, b':'] if c.is_ascii_alphabetic()) {
        return Ok(format!("{text}\\").into());
    }
    if text.starts_with('~') {
        return home(text).ok_or_else(|| E::Invalid(format!("Invalid directory path: {raw}")));
    }
    Ok(text.into())
}

// Inspect each redirect itself before following its destination; never browse a UNC target.
fn resolve(path: &Path, hops: u8) -> io::Result<PathBuf> {
    let path = dunce::simplified(path);
    if unc(path) {
        return Err(io::Error::new(io::ErrorKind::Unsupported, "remote path"));
    }
    if hops > 40 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "redirect loop"));
    }
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::Normal(_) => {
                out.push(c);
                match out.symlink_metadata() {
                    Ok(meta) if crate::files::sandbox::pointer(&meta) => {
                        let link = fs::read_link(&out)?;
                        out.pop();
                        out = resolve(&out.join(dunce::simplified(&link)), hops + 1)?;
                    }
                    Err(e)
                        if !matches!(
                            e.kind(),
                            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                        ) =>
                    {
                        return Err(e);
                    }
                    _ => (),
                }
            }
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => (),
            _ => out.push(c),
        }
    }
    Ok(out)
}

#[cfg(windows)]
fn drives() -> Result<Vec<String>> {
    // This no-argument Win32 query only returns the drive-letter mask; it does not open volumes.
    let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
    if mask == 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok((0..26)
        .filter(|n| mask & (1 << n) != 0)
        .map(|n| format!("{}:\\", char::from(b'A' + n)))
        .collect())
}
#[cfg(not(windows))]
fn drives() -> Result<Vec<String>> {
    Ok(vec!["/".into()])
}

fn hidden(entry: &fs::DirEntry, name: &str) -> bool {
    if name.starts_with(['.', '$'])
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "system volume information" | "recovery" | "perflogs"
        )
    {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        entry
            .path()
            .symlink_metadata()
            .map_or(true, |m| m.file_attributes() & 6 != 0)
    }
    #[cfg(not(windows))]
    {
        let _ = entry;
        false
    }
}

fn entries(root: &Path) -> Result<Vec<DirectoryEntry>> {
    let mut keep = BinaryHeap::new();
    let listing = fs::read_dir(root)
        .map_err(|_| E::Invalid(format!("Cannot access directory: {}", root.display())))?;
    for (ordinal, item) in listing.enumerate() {
        let entry = item?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if hidden(&entry, &name) {
            continue;
        }
        let entry_path = entry.path();
        let Ok(physical) = resolve(&entry_path, 0) else {
            continue;
        };
        if !physical.is_dir() {
            continue;
        }
        let git = resolve(&physical.join(".git"), 0).is_ok_and(|p| p.exists());
        keep.push((!git, name.to_lowercase(), ordinal, name));
        if keep.len() > LIMIT {
            keep.pop();
        }
    }
    Ok(keep
        .into_sorted_vec()
        .into_iter()
        .map(|(not_git, _, _, name)| DirectoryEntry {
            path: root.join(&name).display().to_string(),
            name,
            is_git_repo: !not_git,
        })
        .collect())
}

pub fn browse(raw: Option<&str>) -> Result<Browse> {
    let raw = raw.unwrap_or("");
    let path = target(raw)?;
    // GetFullPathName on Windows collapses '..' before traversing junctions. On Unix
    // `absolute` preserves it, so resolve follows the symlink before taking its parent.
    let absolute = std::path::absolute(path)?;
    let resolved = resolve(&absolute, 0).map_err(|e| match e.kind() {
        io::ErrorKind::Unsupported => E::Invalid("UNC network paths are not supported".into()),
        io::ErrorKind::InvalidInput => E::Invalid(format!("Invalid directory path: {raw}")),
        _ => E::Missing(format!("Cannot resolve directory: {raw}")),
    })?;
    if !resolved.is_dir() {
        return Err(E::Missing(format!(
            "Directory does not exist: {}",
            resolved.display()
        )));
    }
    let resolved = dunce::canonicalize(&resolved)?;
    if unc(&resolved) {
        return Err(E::Invalid("UNC network paths are not supported".into()));
    }
    Ok(Browse {
        current_path: resolved.display().to_string(),
        parent_path: resolved.parent().map(|p| p.display().to_string()),
        drives: drives()?,
        entries: entries(&resolved)?,
    })
}
