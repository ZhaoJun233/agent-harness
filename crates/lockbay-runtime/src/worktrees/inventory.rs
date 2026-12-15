use super::{git, layout};
use crate::artifacts::{ArtifactError, Result};
use lockbay_core::SafeId;
use std::{collections::BTreeMap, fs, path::Path};

fn insert(ids: &mut BTreeMap<String, String>, prefix: &str, name: &str) -> Result<()> {
    if name.parse::<SafeId>().is_err() {
        return Ok(());
    }
    let branch = format!("{prefix}/{name}");
    if ids
        .insert(name.to_owned(), branch.clone())
        .is_some_and(|prev| prev != branch)
    {
        return Err(ArtifactError::Conflict("Ambiguous worktree layout".into()));
    }
    Ok(())
}

pub(crate) fn inventory(root: &Path) -> Result<BTreeMap<String, String>> {
    let mut ids = BTreeMap::new();
    for prefix in ["lockbay", "harness"] {
        let zone = root.join(format!(".{prefix}"));
        layout::plain(&zone)?;
        for sub in ["worktrees", "env-links"] {
            let dir = zone.join(sub);
            layout::plain(&dir)?;
            if !layout::exists(&dir)? {
                continue;
            }
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                let kind = entry.file_type()?;
                if sub == "worktrees" && kind.is_dir() {
                    layout::plain(&entry.path())?;
                    insert(&mut ids, prefix, &name)?;
                } else if sub == "env-links"
                    && kind.is_file()
                    && let Some(id) = name.strip_suffix(".json")
                {
                    layout::plain(&entry.path())?;
                    insert(&mut ids, prefix, id)?;
                }
            }
        }
    }
    if root.join(".git").exists() {
        layout::plain(&root.join(".git"))?;
        let refs = git::text(
            root,
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/heads/lockbay/",
                "refs/heads/harness/",
            ],
        )?;
        for line in refs.lines() {
            if let Some((prefix, name)) = line
                .strip_prefix("refs/heads/")
                .and_then(|s| s.split_once('/'))
                && matches!(prefix, "lockbay" | "harness")
            {
                insert(&mut ids, prefix, name)?;
            }
        }
    }
    Ok(ids)
}
