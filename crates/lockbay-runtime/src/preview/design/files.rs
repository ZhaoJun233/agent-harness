use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use std::{
    io::{self, Write},
    path::Path,
};
use uuid::Uuid;
pub(super) fn folder(root: &Path, name: &str) -> Result<Dir> {
    let mut dir = Dir::open_ambient_dir(root, ambient_authority())?;
    for part in [".lockbay", name] {
        if let Err(e) = dir.create_dir(part)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e.into());
        }
        dir = dir.open_dir_nofollow(part).map_err(|_| {
            E::Forbidden(format!(
                "Refusing to write through symlinked {}",
                if part == ".lockbay" {
                    part.into()
                } else {
                    format!(".lockbay/{part}")
                }
            ))
        })?;
    }
    Ok(dir)
}
pub(super) fn publish(dir: &Dir, name: &str, bytes: &[u8]) -> Result<()> {
    let tmp = format!(".{}.tmp", Uuid::new_v4().simple());
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_fs_ext::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = dir.open_with(&tmp, &opts)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        dir.hard_link(&tmp, dir, name)
    })();
    let cleanup = dir.remove_file(&tmp);
    result?;
    cleanup?;
    Ok(())
}
