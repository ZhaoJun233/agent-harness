mod atomic;
mod preview;
pub(crate) mod sandbox;
mod wire;

use crate::{artifacts::Result, worktrees::Worktree};
use cap_std::{ambient_authority, fs::Dir};
use lockbay_core::{ConfinedRelPath, SafeId};
use std::path::{Path, PathBuf};
pub use wire::{Edit, Entry, Listing, Preview, Written};

pub struct Files {
    root: PathBuf,
    dir: Dir,
    worktree: Option<String>,
    protected: Vec<String>,
}

impl Files {
    pub fn open(repo: &Path, id: Option<&SafeId>) -> Result<Self> {
        let (root, protected) = if let Some(id) = id {
            Worktree::locate(repo, id)?.file_scope()?
        } else {
            (dunce::canonicalize(repo)?, Vec::new())
        };
        let dir = Dir::open_ambient_dir(&root, ambient_authority())?;
        Ok(Self {
            root,
            dir,
            worktree: id.map(ToString::to_string),
            protected,
        })
    }
    pub fn list(&self, path: &ConfinedRelPath) -> Result<Listing> {
        preview::list(self, path)
    }
    pub fn read(&self, path: &ConfinedRelPath) -> Result<Preview> {
        preview::read(self, path)
    }
    pub fn write(&self, path: &ConfinedRelPath, edit: &Edit) -> Result<Written> {
        atomic::write(self, path, edit)
    }
    fn grafted(&self, path: &ConfinedRelPath) -> bool {
        let key = |s: &str| {
            if cfg!(any(windows, target_os = "macos")) {
                s.to_lowercase()
            } else {
                s.into()
            }
        };
        let name = key(path.as_str());
        self.protected.iter().map(|s| key(s)).any(|s| {
            name == s
                || name
                    .strip_prefix(&s)
                    .is_some_and(|tail| tail.starts_with('/'))
        })
    }
}
