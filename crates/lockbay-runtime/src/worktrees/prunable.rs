use super::{Worktree, git, layout, ownership};
use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use std::{io::Read, path::Path};

fn conflict() -> E {
    E::Conflict("Cannot verify stale worktree registration".into())
}

fn marker(admin: &Dir, name: &str) -> Result<String> {
    let mut opts = OpenOptions::new();
    opts.read(true).follow(FollowSymlinks::No);
    if !admin.symlink_metadata(name)?.is_file() {
        return Err(conflict());
    }
    let mut text = String::new();
    admin
        .open_with(name, &opts)?
        .take(16385)
        .read_to_string(&mut text)?;
    if text.len() > 16384 {
        return Err(conflict());
    }
    Ok(text.trim_end_matches(['\r', '\n']).to_owned())
}

/// Forget exactly one offline admin directory. `git worktree prune` would prune other IDs;
/// `git worktree remove` would also act on a checkout that came back online mid-recovery.
pub(super) fn forget(t: &Worktree, oid: Option<&str>) -> Result<()> {
    let root = Dir::open_ambient_dir(git::common(&t.repo)?, ambient_authority())?
        .open_dir_nofollow("worktrees")?;
    let mut selected = None;
    let expected = t.path.join(".git");
    for entry in root.entries()? {
        let entry = entry?;
        let admin = root.open_dir_nofollow(entry.file_name())?;
        let raw = marker(&admin, "gitdir")?;
        if dunce::simplified(Path::new(&raw)) != expected {
            continue;
        }
        if selected.is_some() {
            return Err(conflict());
        }
        selected = Some(admin);
    }
    let admin = selected.ok_or_else(conflict)?;
    let r = ownership::registration(t)?;
    let head = marker(&admin, "HEAD")?;
    let matches = match r.branch.as_deref() {
        Some(branch) => branch == t.reference() && head == format!("ref: {branch}"),
        None => git::oid(&head),
    };
    if !matches
        || !r.found
        || !r.prunable
        || r.elsewhere
        || r.locked
        || layout::exists(&t.path)?
        || ownership::branch_oid(t)?.as_deref() != oid
    {
        return Err(conflict());
    }
    super::pointers::verify_plain(&admin, Path::new(""))?;
    admin.remove_open_dir_all()?;
    Ok(())
}
