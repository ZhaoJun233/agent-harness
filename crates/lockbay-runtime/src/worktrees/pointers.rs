use super::{Worktree, git, graft, layout, manifest::Manifest};
use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use std::{
    ffi::OsStr,
    fs, io,
    path::{Component, Path},
};

pub(super) fn unlink(path: &Path) -> io::Result<()> {
    let m = path.symlink_metadata()?;
    if !layout::link(&m) {
        return Err(io::Error::other("pointer identity changed"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x10 != 0 {
            return fs::remove_dir(path);
        }
    }
    fs::remove_file(path)
}

fn internal(path: &Path, root: &Path) -> bool {
    if let Ok(p) = dunce::canonicalize(path) {
        return p.starts_with(root);
    }
    // Only accept a missing tail after proving its nearest existing ancestor; never accept a loop.
    let Ok(link) = fs::read_link(path) else {
        return false;
    };
    let Some(base) = path.parent() else {
        return false;
    };
    let absolute = base.join(link);
    // A missing tail after `link/..` is ambiguous: lexical and filesystem parents can differ.
    if absolute.components().any(|p| p == Component::ParentDir) {
        return false;
    }
    let mut target = dunce::simplified(&absolute).to_owned();
    loop {
        match target.symlink_metadata() {
            Ok(_) => return dunce::canonicalize(target).is_ok_and(|p| p.starts_with(root)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !target.pop() {
                    return false;
                }
            }
            _ => return false,
        }
    }
}

fn committed(t: &Worktree, path: &Path) -> Result<bool> {
    #[cfg(windows)]
    if junction::exists(path)? {
        return Ok(false);
    }
    let rel = path
        .strip_prefix(&t.path)
        .map_err(io::Error::other)?
        .to_str()
        .ok_or_else(|| E::Conflict("Invalid pointer name".into()))?
        .replace('\\', "/");
    let tree = git::text(
        &t.path,
        &["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", &rel],
    )?;
    if !tree.starts_with("120000 blob ") {
        return Ok(false);
    }
    Ok(git::run(
        &t.path,
        &[
            "--literal-pathspecs",
            "-c",
            "core.symlinks=true",
            "diff-index",
            "--quiet",
            "HEAD",
            "--",
            &rel,
        ],
    )?
    .status
    .success())
}

fn scan(
    root: &Dir,
    base: &Path,
    mut inspect: impl FnMut(&Dir, &OsStr, &Path) -> Result<()>,
) -> Result<()> {
    let mut pending = vec![(root.try_clone()?, base.to_owned())];
    while let Some((dir, base)) = pending.pop() {
        for item in dir.entries()? {
            let entry = item?;
            let name = entry.file_name();
            let path = base.join(&name);
            let meta = dir.symlink_metadata(&name)?;
            #[cfg(windows)]
            let pointer = cap_std::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0;
            #[cfg(not(windows))]
            let pointer = meta.is_symlink();
            if pointer {
                inspect(&dir, &name, &path)?;
            } else if meta.is_dir() {
                pending.push((dir.open_dir_nofollow(&name)?, path));
            }
        }
    }
    Ok(())
}

/// Only the complete, read-only second scan can issue this single-use proof.
pub(super) struct VerifiedPointers<'a> {
    tree: &'a Worktree,
    root: Dir,
}
impl<'a> VerifiedPointers<'a> {
    pub(super) fn into_parts(self) -> (&'a Worktree, Dir) {
        (self.tree, self.root)
    }
}

pub(super) fn detach(t: &Worktree, m: &Manifest, allow_committed: bool) -> Result<()> {
    let root = Dir::open_ambient_dir(&t.path, ambient_authority())?;
    let mut pointers = Vec::new();
    scan(&root, &t.path, |dir, name, p| {
        let graft =
            (m.links.iter().any(|l| l == "node_modules") || !m.links_known) && graft::matches(t, p);
        if !graft && !internal(p, &t.path) && !(allow_committed && committed(t, p)?) {
            return Err(E::Conflict(format!("Unmanaged pointer: {}", p.display())));
        }
        pointers.push((p.to_owned(), dir.read_link_contents(name)?));
        Ok(())
    })?;
    for (p, expected) in pointers {
        // Pin every ancestor: unlink must not follow a replaced parent out of the worktree.
        let rel = p.strip_prefix(&t.path).map_err(io::Error::other)?;
        let mut dir = root.try_clone()?;
        for component in rel.parent().unwrap_or(Path::new("")).components() {
            dir = dir.open_dir_nofollow(component.as_os_str())?;
        }
        let name = rel
            .file_name()
            .ok_or_else(|| io::Error::other("empty pointer path"))?;
        if dir.read_link_contents(name)? != expected {
            return Err(E::Conflict("Pointer changed during teardown".into()));
        }
        dir.remove_file_or_symlink(name)?;
    }
    Ok(())
}

pub(super) fn verify(t: &Worktree, root: Dir) -> Result<VerifiedPointers<'_>> {
    verify_plain(&root, &t.path)?;
    Ok(VerifiedPointers { tree: t, root })
}

pub(super) fn verify_plain(root: &Dir, path: &Path) -> Result<()> {
    scan(root, path, |_, _, _| {
        Err(E::Conflict("Pointers changed during teardown".into()))
    })
}
