use crate::{
    RegistryError,
    wire::{Metadata, MetadataVersion},
};
use lockbay_store::WorkspaceRoot;
use std::{
    path::{Path, PathBuf},
    process::Command,
};

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd
        .env_clear()
        .envs(crate::child_env::inherited())
        .args(["-c", "core.quotepath=false"])
        .args(args)
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn unc(path: &Path) -> bool {
    let raw = path.as_os_str().to_string_lossy();
    ["\\\\", "//", "\\/", "/\\"]
        .iter()
        .any(|prefix| raw.starts_with(prefix))
}

pub(super) fn resolve(path: &Path) -> Result<WorkspaceRoot, RegistryError> {
    if unc(path) {
        return Err(RegistryError::Unc(path.display().to_string()));
    }
    let physical = WorkspaceRoot::resolve(path).map_err(|_| {
        RegistryError::MissingDirectory(
            std::path::absolute(path)
                .unwrap_or_else(|_| path.into())
                .display()
                .to_string(),
        )
    })?;
    let root = Path::new(physical.path());
    if unc(root) {
        return Err(RegistryError::Unc(physical.path().into()));
    }
    let Some(raw) = git(root, &["rev-parse", "--show-toplevel", "--git-common-dir"]) else {
        return Ok(physical);
    };
    let mut lines = raw.lines();
    let (Some(top), Some(common)) = (lines.next(), lines.next()) else {
        return Ok(physical);
    };
    let top = PathBuf::from(top);
    let common = WorkspaceRoot::resolve(&root.join(common))?;
    let git_dir = Path::new(common.path());
    let effective = git_dir
        .parent()
        .filter(|main| {
            git_dir.ends_with(".git")
                && [".harness", ".lockbay"]
                    .iter()
                    .any(|name| top.starts_with(main.join(name)))
        })
        .unwrap_or(&top);
    Ok(WorkspaceRoot::resolve(effective)?)
}

pub(super) fn inspect(root: &WorkspaceRoot, version: MetadataVersion) -> Metadata {
    let path = Path::new(root.path());
    let is_git_repo = git(path, &["rev-parse", "--show-toplevel"]).is_some();
    let head = is_git_repo
        .then(|| git(path, &["rev-parse", "--quiet", "--verify", "HEAD"]))
        .flatten();
    let branch = is_git_repo
        .then(|| git(path, &["symbolic-ref", "--quiet", "--short", "HEAD"]))
        .flatten()
        .or_else(|| head.as_ref().map(|_| String::from("HEAD")));
    Metadata {
        workspace_id: root.id().to_string(),
        repo_root: root.path().into(),
        branch,
        head_commit: head,
        is_git_repo,
        metadata_version: version,
    }
}
