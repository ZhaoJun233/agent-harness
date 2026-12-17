use super::{Registry, Sessions, error_kind};
use crate::{Directory, RegistryError, workspace};
use lockbay_store::{RegistryDisk, WorkspaceRoot};
use std::{
    path::Path,
    sync::{Arc, atomic::AtomicBool},
};

const LIMIT: usize = 8;

impl Registry {
    pub fn start(initial: &Path, dir: Directory<'_>) -> Result<Self, RegistryError> {
        let initial = workspace::resolve(initial)?;
        Self::open(Some(initial), dir)
    }

    /// Packaged default startup: restore saved workspaces, otherwise start with zero mounts.
    /// Never resolves or locks the process cwd, so read-only install directories stay untouched.
    pub fn start_default(dir: Directory<'_>) -> Result<Self, RegistryError> {
        Self::open(None, dir)
    }

    fn open(initial: Option<WorkspaceRoot>, dir: Directory<'_>) -> Result<Self, RegistryError> {
        let disk = RegistryDisk::open(dir.data)?;
        let (saved, warnings) = disk.load_with_warnings(dir.legacy)?;
        for warning in warnings {
            tracing::warn!(%warning, "saved workspace record warning");
        }
        let mut state = Sessions {
            audit: crate::audit::Audit::open(dir.data),
            mounts: Vec::new(),
            active: None,
            recent: saved.recent.clone(),
            revision: 1,
            instance: uuid::Uuid::new_v4().simple().to_string(),
            next_mount: 1,
            shutdown: Arc::new(AtomicBool::new(false)),
        };
        let reserved = usize::from(initial.is_some());
        let mut retained_busy: Vec<String> = Vec::new();
        for path in saved.open_roots.iter().take(LIMIT) {
            if !Path::new(path).is_absolute() {
                tracing::warn!(path = %path, "skipping relative saved workspace");
                continue;
            }
            let has_initial = initial
                .as_ref()
                .is_some_and(|target| state.mounts.iter().any(|m| m.root.id() == target.id()));
            let Ok(root) = workspace::resolve(Path::new(path)) else {
                tracing::warn!(path = %path, "skipping unresolvable saved workspace");
                continue;
            };
            if state.mounts.len() >= LIMIT - reserved
                && !initial
                    .as_ref()
                    .is_some_and(|target| root.id() == target.id())
                && !has_initial
            {
                continue;
            }
            if let Err(err) = state.mount(root) {
                if matches!(&err, RegistryError::Busy(_)) {
                    retained_busy.push(path.clone());
                }
                tracing::warn!(reason = error_kind(&err), path = %path, "skipping saved workspace");
            }
        }
        match initial {
            Some(root) => {
                let id = state.mount(root)?;
                state.select(id)?;
            }
            None => {
                let active_id = saved
                    .active_root
                    .as_deref()
                    .filter(|active| Path::new(active).is_absolute())
                    .and_then(|active| {
                        state
                            .mounts
                            .iter()
                            .find(|m| Path::new(m.root.path()) == Path::new(active))
                            .map(|m| m.meta.workspace_id.clone())
                    })
                    .or_else(|| state.mounts.first().map(|m| m.meta.workspace_id.clone()));
                if let Some(id) = active_id {
                    state.select(id)?;
                }
            }
        }
        let mut to_save = state.saved();
        for busy in retained_busy {
            if !to_save.open_roots.contains(&busy) {
                to_save.open_roots.push(busy);
            }
        }
        disk.save(&to_save)?;
        Ok(Self { state, disk })
    }
}
