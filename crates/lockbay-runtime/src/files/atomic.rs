use super::{
    Edit, Files, Written,
    sandbox::{lines, mtime, nofollow, pinned_dir, target},
};
use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::MetadataExt;
use cap_std::fs::{Dir, OpenOptions};
use lockbay_core::{ConfinedRelPath, content_etag};
use std::{
    ffi::OsStr,
    io::{Read, Write},
    path::Path,
    time::Duration,
};

const MAX: usize = 1_048_576;

struct Temp<'a> {
    dir: &'a Dir,
    name: String,
}
impl Drop for Temp<'_> {
    fn drop(&mut self) {
        let _ = self.dir.remove_file(&self.name);
    }
}

fn check(
    dir: &Dir,
    name: &OsStr,
    path: &ConfinedRelPath,
    edit: &Edit,
) -> Result<cap_std::fs::Permissions> {
    let file = dir.open_with(name, &nofollow()).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            E::Forbidden(format!("Permission denied: {path}"))
        } else {
            E::Io(e)
        }
    })?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(E::Invalid(format!("Not a regular file: {path}")));
    }
    if meta.permissions().readonly() {
        return Err(E::Forbidden("File is read-only".into()));
    }
    #[cfg(unix)]
    {
        let mut access = nofollow();
        access.write(true);
        dir.open_with(name, &access)
            .map_err(|_| E::Forbidden("File is read-only".into()))?;
    }
    let mut current = Vec::new();
    file.take(MAX as u64 + 1).read_to_end(&mut current)?;
    if current.len() > MAX {
        return Err(E::Invalid(format!(
            "File exceeds maximum editable size of {MAX} bytes"
        )));
    }
    if current.contains(&0) || std::str::from_utf8(&current).is_err() {
        return Err(E::Invalid(format!("Cannot write to binary file: {path}")));
    }
    if !edit.force_overwrite && edit.expected_etag.as_deref() != Some(&content_etag(&current)) {
        return Err(E::Conflict(
            "File was modified on disk; reload or force overwrite".into(),
        ));
    }
    Ok(meta.permissions())
}

pub(super) fn write(scope: &Files, path: &ConfinedRelPath, edit: &Edit) -> Result<Written> {
    if path.as_str().is_empty() {
        return Err(E::Invalid("File path must not be empty".into()));
    }
    if path.is_sensitive() {
        return Err(E::Forbidden(
            "Writing to sensitive files is forbidden".into(),
        ));
    }
    if scope.grafted(path) {
        return Err(E::Forbidden(
            "Writing to grafted worktree files is forbidden".into(),
        ));
    }
    let rel = Path::new(path.as_str());
    let parent = rel.parent().unwrap_or(Path::new(""));
    let name = rel
        .file_name()
        .ok_or_else(|| E::Invalid("File path must not be empty".into()))?;
    let mut cursor = scope.root.clone();
    for part in rel.components() {
        cursor.push(part);
        if std::fs::symlink_metadata(&cursor).is_ok_and(|m| super::sandbox::pointer(&m)) {
            return Err(E::Forbidden("Writing through symlinks is forbidden".into()));
        }
    }
    let t = target(scope, path, false)?;
    if t.linked || t.sensitive {
        return Err(E::Forbidden("Writing through symlinks is forbidden".into()));
    }
    if !t.meta.is_file() {
        return Err(E::Invalid(format!("Not a regular file: {path}")));
    }
    if edit.content.contains('\0') {
        return Err(E::Invalid(
            "Binary NUL byte is not allowed in content".into(),
        ));
    }
    if edit.content.len() > MAX {
        return Err(E::Invalid(format!(
            "Payload exceeds maximum write size of {MAX} bytes"
        )));
    }
    let dir = pinned_dir(&scope.dir, parent)?;
    let id = dir.dir_metadata()?;
    let permissions = check(&dir, name, path, edit)?;
    let tmp = format!(".lockbay-edit-{}.tmp", uuid::Uuid::new_v4());
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use cap_fs_ext::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = dir.open_with(&tmp, &opts)?;
    let tmp = Temp {
        dir: &dir,
        name: tmp,
    };
    file.write_all(edit.content.as_bytes())?;
    file.set_permissions(permissions)?;
    file.sync_all()?;
    let stamp = mtime(file.into_std().metadata()?.modified()?)?;
    for delay in [Some(20), Some(30), Some(50), Some(60), Some(80), None] {
        let again = pinned_dir(&scope.dir, parent)?.dir_metadata()?;
        if (id.dev(), id.ino()) != (again.dev(), again.ino()) {
            return Err(E::Conflict(
                "Workspace directory changed during save".into(),
            ));
        }
        check(&dir, name, path, edit)?;
        match dir.rename(&tmp.name, &dir, name) {
            Ok(()) => break,
            Err(err) if cfg!(windows) && matches!(err.raw_os_error(), Some(5 | 32 | 33)) => {
                let Some(ms) = delay else {
                    return Err(E::Conflict(format!(
                        "File is temporarily locked; retry saving: {path}"
                    )));
                };
                std::thread::sleep(Duration::from_millis(ms));
            }
            Err(e) => return Err(E::Io(e)),
        }
    }
    Ok(Written {
        rel_path: path.to_string(),
        worktree_id: scope.worktree.clone(),
        size: edit.content.len() as u64,
        line_count: lines(&edit.content).count(),
        etag: content_etag(edit.content.as_bytes()),
        mtime_ns: stamp,
    })
}
