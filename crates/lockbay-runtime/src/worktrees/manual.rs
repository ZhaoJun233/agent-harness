use super::{Removal, Worktree, layout, ownership};
use crate::artifacts::Result;
use crate::manual::{Notify, Terminals};
use lockbay_core::SafeId;
use std::path::{Path, PathBuf};

impl Worktree {
    pub fn inactive(self, terminals: &Terminals) -> Result<Self> {
        terminals.ensure_worktree_idle(&self.id)?;
        Ok(self)
    }
    pub fn prepare_inactive_removal(
        self,
        terminals: &Terminals,
        notify: &Notify,
    ) -> Result<Removal> {
        terminals.ensure_worktree_idle(&self.id)?;
        self.prepare_remove().inspect_err(|_| {
            // Git may have removed the directory before releasing the branch failed.
            // Keep the teardown manifest for retry. An I/O error is not proof of absence.
            if matches!(layout::exists(&self.path), Ok(false)) {
                terminals.forget_worktree(&self.id, notify);
            }
        })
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
