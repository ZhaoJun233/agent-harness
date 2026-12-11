use super::{Worktree, layout, manifest, ownership};
use crate::artifacts::{ArtifactError as E, Result};
use lockbay_core::SafeId;
use std::path::Path;

impl Worktree {
    pub(crate) fn recover_binding(
        repo: &Path,
        id: &SafeId,
    ) -> Result<Option<(String, Option<String>)>> {
        let t = Self::locate(repo, id)?;
        if layout::exists(&t.path)? {
            ownership::active(&t, true)?;
            return Ok(Some((
                id.to_string(),
                Some(t.path.to_string_lossy().into_owned()),
            )));
        }
        if !Self::has_owned_artifact(repo, id)? {
            return Ok(None);
        }
        let m = manifest::load(&t)?;
        let reg = ownership::registration(&t)?;
        let oid = ownership::branch_oid(&t)?;
        if reg.locked
            || reg.elsewhere
            || reg.found && !reg.prunable
            || m.as_ref().is_none_or(|m| {
                m.worktree_id != id.to_string()
                    || oid.as_ref().is_some_and(|o| o != &m.teardown_oid)
            })
        {
            return Err(E::Conflict(format!(
                "Cannot verify ownership of branch '{}'",
                t.branch()
            )));
        }
        Ok(Some((id.to_string(), None)))
    }
}
