use crate::Result;
use cargo_metadata::{DependencyKind, MetadataCommand};
use std::{collections::BTreeSet, path::Path};

const MEMBERS: [&str; 5] = [
    "lockbay-core",
    "lockbay-store",
    "lockbay-runtime",
    "lockbay-daemon",
    "lockbay-cli",
];
// An allowlist keeps newly introduced IO frameworks out, including renamed and target-specific deps.
const PURE_DEPS: &[&str] = &["thiserror", "serde", "sha2", "schemars", "serde_json"];

fn allowed(owner: &str, dep: &str, local: bool, kind: DependencyKind) -> bool {
    let allowed_layers: &[&str] = match owner {
        "lockbay-core" => {
            return !local
                && (PURE_DEPS.contains(&dep)
                    || kind == DependencyKind::Development && matches!(dep, "insta" | "proptest"));
        }
        "lockbay-store" => &["lockbay-core"],
        "lockbay-runtime" => &["lockbay-core", "lockbay-store"],
        "lockbay-daemon" | "lockbay-cli" => &["lockbay-core", "lockbay-runtime"],
        _ => return false,
    };
    if local || dep.starts_with("lockbay-") || dep == "xtask" {
        return local && allowed_layers.contains(&dep);
    }
    !matches!(dep, "tauri" | "pyo3")
}

pub(super) fn check(root: &Path) -> Result {
    let metadata = MetadataCommand::new()
        .current_dir(root)
        .no_deps()
        .other_options(vec!["--locked".into()])
        .exec()?;
    let mut found = BTreeSet::new();
    let members = metadata.workspace_packages();
    for pkg in &members {
        let name = pkg.name.as_str();
        let directory = if name == "xtask" {
            root.join(name)
        } else {
            root.join("crates").join(name)
        };
        if pkg.manifest_path.as_std_path() != directory.join("Cargo.toml") {
            return Err(format!(
                "{}: package must live in {}",
                pkg.manifest_path,
                directory.display()
            )
            .into());
        }
        if name == "xtask" {
            continue;
        }
        found.insert(name);
        for dep in &pkg.dependencies {
            let local = dep.path.is_some();
            let target = members.iter().find(|p| p.name == dep.name);
            let authentic =
                !local || target.is_some_and(|p| p.manifest_path.parent() == dep.path.as_deref());
            if !authentic || !allowed(name, &dep.name, local, dep.kind) {
                return Err(format!(
                    "{}: forbidden edge {name} -> {}; move the dependency to its owning layer",
                    pkg.manifest_path, dep.name
                )
                .into());
            }
        }
    }
    if found != BTreeSet::from(MEMBERS) {
        return Err(
            format!("Cargo.toml: expected product members {MEMBERS:?}, found {found:?}").into(),
        );
    }
    for entry in root.join("crates").read_dir()? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && !MEMBERS.contains(&entry.file_name().to_str().unwrap_or(""))
        {
            return Err(format!("{}: unclassified crate directory", entry.path().display()).into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edges_are_directional_and_nonlocal_lookalikes_are_not_layers() {
        let normal = DependencyKind::Normal;
        assert!(allowed("lockbay-runtime", "lockbay-store", true, normal));
        assert!(!allowed("lockbay-runtime", "lockbay-store", false, normal));
        assert!(!allowed("lockbay-runtime", "xtask", true, normal));
        assert!(!allowed("lockbay-daemon", "lockbay-store", true, normal));
        assert!(!allowed("lockbay-store", "lockbay-runtime", true, normal));
        assert!(!allowed("lockbay-cli", "lockbay-daemon", true, normal));
        assert!(!allowed("lockbay-core", "proptest", false, normal));
        assert!(allowed(
            "lockbay-core",
            "proptest",
            false,
            DependencyKind::Development
        ));
        for dep in ["tokio", "axum", "reqwest", "sqlx", "rmcp", "unknown-io"] {
            assert!(!allowed("lockbay-core", dep, false, normal));
        }
    }
}
