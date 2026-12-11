use super::{Worktree, layout, ownership};
use crate::artifacts::Result;
use crate::manual::Terminals;
use lockbay_core::SafeId;
use std::path::{Path, PathBuf};

impl Worktree {
    pub fn inactive(self, terminals: &Terminals) -> Result<Self> {
        terminals.ensure_worktree_idle(&self.id)?;
        Ok(self)
    }
    pub(crate) fn planned_path(&self) -> &Path {
        &self.path
    }
    pub(crate) fn prepare_manual(repo: &Path, id: &SafeId) -> Result<(PathBuf, Option<Self>)> {
        let t = Self::locate(repo, id)?;
        if layout::exists(&t.path)? {
            ownership::active(&t, true)?;
            return Ok((t.path, None));
        }
        t.create(None)?;
        Ok((t.path.clone(), Some(t)))
    }
}
