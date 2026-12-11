use super::logs::{artifact_dir, regular};
use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::{FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::OpenOptions;
use lockbay_core::SafeId;
use std::{
    fs::File,
    io::{self, Write},
    path::{Path, PathBuf},
};

fn writable(db: &Path, folder: &str, name: &str, append: bool) -> Result<File> {
    let dir = artifact_dir(db, folder, true)?
        .ok_or_else(|| io::Error::other("Task directory missing"))?;
    regular(&dir, name)?;
    let mut opts = OpenOptions::new();
    opts.write(true)
        .create(true)
        .append(append)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_fs_ext::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NONBLOCK);
    }
    let file = dir.open_with(name, &opts)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(E::Forbidden(
            "Task artifact must be a single-link regular file".into(),
        ));
    }
    if !append {
        file.set_len(0)?;
    }
    Ok(file.into_std())
}
pub(crate) fn log(db: &Path, id: &SafeId) -> Result<File> {
    writable(db, "logs", &format!("{id}.log"), true)
}
pub(crate) fn prompt(
    db: &Path,
    id: &SafeId,
    body: &str,
    feedback: Option<&str>,
) -> Result<PathBuf> {
    let name = format!("{id}.md");
    let mut file = writable(db, "prompts", &name, false)?;
    file.write_all(body.trim().as_bytes())?;
    if let Some(text) = feedback.filter(|s| !s.trim().is_empty()) {
        write!(
            file,
            "\n\n## Verification Failure Feedback (Auto-Fix Round)\n```text\n{}\n```",
            text.trim()
        )?;
    }
    file.write_all(b"\n")?;
    Ok(db.with_file_name("prompts").join(name))
}
