use super::{Worktree, diff::protected, git};
use crate::artifacts::{ArtifactError as E, Result};
use std::collections::{BTreeMap, BTreeSet};

fn tree(t: &Worktree, rev: &str, extra: &[String]) -> Result<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    let raw = git::text(&t.repo, &["ls-tree", "-r", "-z", rev])?;
    for record in raw.split('\0').filter(|s| !s.is_empty()) {
        let (object, path) = record
            .split_once('\t')
            .ok_or_else(|| E::Conflict("Invalid Git tree record".into()))?;
        if protected(path, extra) {
            map.insert(path.into(), object.into());
        }
    }
    Ok(map)
}

pub(super) fn guard(t: &Worktree, extra: &[String]) -> Result<()> {
    let main = git::checked_oid(&t.repo, "HEAD")?;
    let tip = git::checked_oid(&t.repo, &t.reference())?;
    guard_range(t, &main, &tip, extra)
}
pub(super) fn guard_range(t: &Worktree, main: &str, tip: &str, extra: &[String]) -> Result<()> {
    let mut allowed = BTreeSet::new();
    allowed.extend(tree(t, main, extra)?);
    for rev in git::text(&t.repo, &["rev-list", &format!("{tip}..{main}")])?.lines() {
        allowed.extend(tree(t, rev, extra)?);
    }
    let mut hits = BTreeSet::new();
    for rev in git::text(&t.repo, &["rev-list", &format!("{main}..{tip}")])?.lines() {
        for entry in tree(t, rev, extra)? {
            if !allowed.contains(&entry) {
                hits.insert(entry.0);
            }
        }
    }
    let changes = git::text(
        &t.repo,
        &[
            "diff",
            "--name-only",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--diff-filter=ACMRT",
            "-z",
            &format!("{main}...{tip}"),
            "--",
        ],
    )?;
    let base = tree(t, main, extra)?;
    let target = tree(t, tip, extra)?;
    for p in changes.split('\0').filter(|p| protected(p, extra)) {
        if base.get(p) != target.get(p) {
            hits.insert(p.into());
        }
    }
    if !hits.is_empty() {
        return Err(E::Conflict(format!(
            "Refusing to merge: protected paths in history ({})",
            hits.into_iter().collect::<Vec<_>>().join(", ")
        )));
    }
    Ok(())
}
