use super::{Worktree, git, graft, history, manifest, merge, ownership};
use crate::artifacts::{ArtifactError as E, Result};
use lockbay_store::TaskRecord;

fn ancestor(t: &Worktree, left: &str, right: &str) -> Result<bool> {
    match git::run(&t.repo, &["merge-base", "--is-ancestor", left, right])?
        .status
        .code()
    {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(E::Git("Cannot verify dependency ancestry".into())),
    }
}
impl Worktree {
    /// Divergent parent snapshots may converge after a merge. Invalid history is terminal.
    pub(crate) fn execution_base(&self, parents: &[TaskRecord]) -> Result<Option<String>> {
        let main = git::checked_oid(&self.repo, "HEAD")?;
        let mut refs = Vec::new();
        let mut unmerged = false;
        for p in parents {
            Self::validate_parent_inheritable(
                &self.repo,
                &p.task_id,
                p.snapshot_commit.as_deref(),
                p.worktree_id.as_deref(),
            )?;
            let sha = p
                .snapshot_commit
                .as_deref()
                .ok_or_else(|| E::Conflict("Missing parent snapshot".into()))?;
            unmerged |= !ancestor(self, sha, &main)?;
            refs.push(sha);
        }
        if !unmerged {
            return Ok(Some(main));
        }
        for &tip in &refs {
            let mut covers = true;
            for &other in &refs {
                if !ancestor(self, other, tip)? {
                    covers = false;
                    break;
                }
            }
            if covers {
                history::guard_range(self, &main, tip, &[])?;
                return Ok(Some(tip.into()));
            }
        }
        Ok(None)
    }
    pub(crate) fn complete_snapshot(&self) -> Result<String> {
        ownership::active(self, true)?;
        let m = manifest::load(self)?
            .ok_or_else(|| E::Conflict("Task worktree manifest missing".into()))?;
        let extra = manifest::exclusions(self, Some(&m))?;
        let result = (|| {
            graft::detach_env(self, &m)?;
            merge::snapshot(self, &extra)?;
            history::guard(self, &extra)?;
            git::checked_oid(&self.repo, &self.reference())
        })();
        ownership::active(self, true)?;
        graft::install(self, &m.base_commit)?;
        result
    }
}
