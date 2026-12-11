use super::DesignAssets;
use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use std::{
    io::{self, Read, Write},
    path::Path,
};

pub(crate) fn materialize(repo: &Path, tree: &Path, assets: &DesignAssets) -> Result<()> {
    if !lockbay_core::is_valid_design_note(&assets.note)
        || assets
            .screenshot
            .as_deref()
            .is_some_and(|s| !lockbay_core::is_valid_design_screenshot(s))
    {
        return Err(E::Forbidden("Invalid design attachment path".into()));
    }
    for (rel, limit) in [
        (Some(assets.note.as_str()), 256 * 1024),
        (assets.screenshot.as_deref(), 8 * 1024 * 1024),
    ] {
        if let Some(rel) = rel {
            copy(repo, tree, Path::new(rel), limit)?;
        }
    }
    Ok(())
}
fn parent(root: &Path, rel: &Path, create: bool) -> Result<Dir> {
    let mut dir = Dir::open_ambient_dir(root, ambient_authority())?;
    for part in rel
        .parent()
        .ok_or_else(|| io::Error::other("Missing attachment directory"))?
        .iter()
    {
        if create
            && let Err(e) = dir.create_dir(part)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e.into());
        }
        dir = dir.open_dir_nofollow(part)?;
    }
    Ok(dir)
}
fn copy(repo: &Path, tree: &Path, rel: &Path, limit: u64) -> Result<()> {
    let name = rel
        .file_name()
        .ok_or_else(|| io::Error::other("Invalid attachment name"))?;
    let mut ro = OpenOptions::new();
    ro.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    cap_fs_ext::OpenOptionsExt::custom_flags(&mut ro, libc::O_NONBLOCK);
    let src = parent(repo, rel, false)?.open_with(name, &ro)?;
    let m = src.metadata()?;
    if !m.is_file() || m.nlink() != 1 || m.len() > limit {
        return Err(E::Forbidden(
            "Invalid or oversized design attachment".into(),
        ));
    }
    let mut bytes = Vec::new();
    src.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(E::Invalid("Design attachment exceeds size limit".into()));
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_fs_ext::OpenOptionsExt;
        opts.mode(cap_std::fs::PermissionsExt::mode(&m.permissions()) & 0o600);
    }
    parent(tree, rel, true)?
        .open_with(name, &opts)?
        .write_all(&bytes)?;
    Ok(())
}
