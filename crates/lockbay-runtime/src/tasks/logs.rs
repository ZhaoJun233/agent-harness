use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use lockbay_core::{SafeId, strip_ansi};
use std::{
    fs,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const MAX_READ_LOG_BYTES: u64 = 512 * 1024;
const TRUNCATED_HEADER: &str = "[... earlier log truncated ...]\n";

fn is_redirect(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

pub(super) fn plain(path: &Path) -> Result<()> {
    match path.symlink_metadata() {
        Ok(m) if is_redirect(&m) => Err(E::Forbidden("Task artifact contains a redirect".into())),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub(super) fn db_path(repo: &Path) -> Result<PathBuf> {
    let harness_dir = repo.join(".harness");
    let lockbay_dir = repo.join(".lockbay");
    for dir in [&harness_dir, &lockbay_dir] {
        plain(dir)?;
        for name in [
            "blackboard.db",
            "blackboard.db-wal",
            "blackboard.db-shm",
            "blackboard.db-journal",
        ] {
            plain(&dir.join(name))?;
        }
    }
    let harness_db = harness_dir.join("blackboard.db");
    let lockbay_db = lockbay_dir.join("blackboard.db");
    if harness_db.exists() && lockbay_db.exists() {
        return Err(E::Conflict("Ambiguous task database layout".into()));
    }
    if !harness_db.exists() && lockbay_db.exists() {
        return Ok(lockbay_db);
    }
    Ok(harness_db)
}

pub(super) fn artifact_dir(db: &Path, name: &str, create: bool) -> Result<Option<Dir>> {
    let zone = db
        .parent()
        .ok_or_else(|| io::Error::other("missing task state directory"))?;
    let repo = zone
        .parent()
        .ok_or_else(|| io::Error::other("missing workspace"))?;
    let root = Dir::open_ambient_dir(repo, ambient_authority())?;
    let state = root.open_dir_nofollow(
        zone.file_name()
            .ok_or_else(|| io::Error::other("invalid task state directory"))?,
    )?;
    plain(&zone.join(name))?;
    if create
        && let Err(e) = state.create_dir(name)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    match state.open_dir_nofollow(name) {
        Ok(d) => Ok(Some(d)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub(super) fn regular(dir: &Dir, name: &str) -> Result<bool> {
    let meta = match dir.symlink_metadata(name) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    #[cfg(windows)]
    let redirect = cap_std::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0;
    #[cfg(not(windows))]
    let redirect = meta.is_symlink();
    if redirect {
        return Err(E::Forbidden("Task artifact contains a redirect".into()));
    }
    if !meta.is_file() {
        return Err(E::Forbidden("Task artifact must be a regular file".into()));
    }
    Ok(true)
}

pub(super) fn read_clean(db: &Path, task_id: &SafeId) -> Result<String> {
    let Some(dir) = artifact_dir(db, "logs", false)? else {
        return Ok(String::new());
    };
    let name = format!("{task_id}.log");
    if !regular(&dir, &name)? {
        return Ok(String::new());
    }
    let mut opts = OpenOptions::new();
    opts.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    cap_fs_ext::OpenOptionsExt::custom_flags(&mut opts, libc::O_NONBLOCK);
    let mut file = dir.open_with(&name, &opts)?;
    let meta = file.metadata()?;
    if !meta.is_file() || cap_fs_ext::MetadataExt::nlink(&meta) != 1 {
        return Err(E::Forbidden(
            "Task log must be a single-link regular file".into(),
        ));
    }
    let start = meta.len().saturating_sub(MAX_READ_LOG_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut raw = Vec::new();
    file.take(meta.len().min(MAX_READ_LOG_BYTES))
        .read_to_end(&mut raw)?;
    let text = String::from_utf8_lossy(&raw);
    if start == 0 {
        // Python's short text-file read translates CR as well as CRLF before ANSI cleaning.
        return Ok(strip_ansi(&text.replace("\r\n", "\n").replace('\r', "\n")));
    }
    let tail = text
        .split_once('\n')
        .map_or(text.as_ref(), |(_, tail)| tail);
    Ok(format!("{TRUNCATED_HEADER}{}", strip_ansi(tail)))
}

pub(super) fn delete_artifacts(db: &Path, task_id: &SafeId) -> Result<()> {
    if let Some(logs) = artifact_dir(db, "logs", false)? {
        let name = format!("{task_id}.log");
        if regular(&logs, &name)? {
            logs.remove_file(name)?;
        }
    }
    if let Ok(Some(prompts)) = artifact_dir(db, "prompts", false) {
        let name = format!("{task_id}.md");
        if regular(&prompts, &name).unwrap_or(false) {
            let _ = prompts.remove_file(name);
        }
    }
    Ok(())
}
