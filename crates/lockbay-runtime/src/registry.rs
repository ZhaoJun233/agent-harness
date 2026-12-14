mod inspection;
mod shutdown;
use crate::{Directory, session::Mount, wire::*, workspace};
use inspection::Prepared;
use lockbay_core::SafeId;
use lockbay_store::{RegistryDisk, SavedRoots, StoreError, WorkspaceRoot};
use std::{
    io,
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicBool},
};

const LIMIT: usize = 8;

#[derive(Debug, thiserror::Error)]
pub enum RegistryError {
    #[error("Workspace directory not found: {0}")]
    MissingDirectory(String),
    #[error("Workspace not found: {0}")]
    MissingWorkspace(String),
    #[error("UNC network workspace path is not allowed: {0}")]
    Unc(String),
    #[error("Workspace limit or ID collision")]
    Capacity,
    #[error("Cannot close workspace while orchestrator or agents are active")]
    Active,
    #[error("Workspace '{0}' is already active in another Lockbay instance")]
    Busy(String),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Store(#[from] StoreError),
}

#[derive(Clone)]
struct Sessions {
    audit: crate::audit::Audit,
    mounts: Vec<Mount>,
    active: Option<String>,
    recent: Vec<String>,
    revision: u64,
    instance: String,
    next_mount: u64,
    shutdown: Arc<AtomicBool>,
}

pub enum Change {
    Open(PathBuf),
    Prepared(Box<Prepared>),
    Focus(SafeId),
    Close(SafeId),
}
pub enum Mutation {
    Updated(Snapshot),
    Closed(Closed, Snapshot, Vec<crate::AgentSlot>),
}

pub struct Registry {
    state: Sessions,
    disk: RegistryDisk,
}

impl Sessions {
    fn mount(&mut self, root: WorkspaceRoot) -> Result<String, RegistryError> {
        let id = root.id().to_string();
        if let Some(m) = self.mounts.iter().find(|m| m.meta.workspace_id == id) {
            return if m.root.path() == root.path() {
                Ok(id)
            } else {
                Err(RegistryError::Capacity)
            };
        }
        if self.mounts.len() >= LIMIT {
            return Err(RegistryError::Capacity);
        }
        let version = MetadataVersion {
            instance: self.instance.clone(),
            mount: self.next_mount,
            sequence: 1,
        };
        self.next_mount += 1;
        self.mounts.push(Mount::start(
            root,
            version,
            self.audit.clone(),
            self.shutdown.clone(),
        )?);
        Ok(id)
    }

    fn select(&mut self, id: String) -> Result<(), RegistryError> {
        let m = self
            .mounts
            .iter()
            .find(|m| m.meta.workspace_id == id)
            .ok_or_else(|| RegistryError::MissingWorkspace(id.clone()))?;
        self.recent.retain(|r| r != m.root.path());
        self.recent.insert(0, m.root.path().into());
        self.recent.truncate(LIMIT);
        self.active = Some(id);
        Ok(())
    }

    fn saved(&self) -> SavedRoots {
        SavedRoots {
            open_roots: self.mounts.iter().map(|m| m.root.path().into()).collect(),
            active_root: self
                .mounts
                .iter()
                .find(|m| Some(&m.meta.workspace_id) == self.active.as_ref())
                .map(|m| m.root.path().into()),
            recent: self.recent.clone(),
        }
    }
}

fn error_kind(err: &RegistryError) -> &'static str {
    match err {
        RegistryError::MissingDirectory(_) => "missing_directory",
        RegistryError::MissingWorkspace(_) => "missing_workspace",
        RegistryError::Unc(_) => "unc_path",
        RegistryError::Capacity => "capacity",
        RegistryError::Active => "active",
        RegistryError::Busy(_) => "busy",
        RegistryError::Io(_) => "io",
        RegistryError::Store(_) => "store",
    }
}

impl Registry {
    pub fn start(initial: &Path, dir: Directory<'_>) -> Result<Self, RegistryError> {
        let initial = workspace::resolve(initial)?;
        let disk = RegistryDisk::open(dir.data)?;
        let saved = disk.load(dir.legacy)?;
        let mut state = Sessions {
            audit: crate::audit::Audit::open(dir.data),
            mounts: Vec::new(),
            active: None,
            recent: saved.recent,
            revision: 1,
            instance: uuid::Uuid::new_v4().simple().to_string(),
            next_mount: 1,
            shutdown: Arc::new(AtomicBool::new(false)),
        };
        for path in saved.open_roots.iter().take(LIMIT) {
            let has_initial = state.mounts.iter().any(|m| m.root.id() == initial.id());
            if let Ok(root) = workspace::resolve(Path::new(path))
                && (state.mounts.len() < LIMIT - 1 || root.id() == initial.id() || has_initial)
                && let Err(err) = state.mount(root)
            {
                tracing::warn!(reason = error_kind(&err), "skipping saved workspace");
            }
        }
        let id = state.mount(initial)?;
        state.select(id)?;
        disk.save(&state.saved())?;
        Ok(Self { state, disk })
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            workspaces: self
                .state
                .mounts
                .iter()
                .map(|m| Summary {
                    meta: m.meta.clone(),
                    active_agents: m.terminals.counts().0,
                    orchestrator_running: m.terminals.snapshot().orchestrator_running,
                    pending_approvals: m.terminals.counts().1,
                })
                .collect(),
            active_workspace_id: self.state.active.clone(),
            recent_workspaces: self.state.recent.clone(),
            revision: self.state.revision,
        }
    }

    pub fn change(&mut self, op: Change) -> Result<Mutation, RegistryError> {
        // Publish new state only after persistence succeeds, including on the close path.
        let mut next = self.state.clone();
        let mut closed = None;
        match op {
            Change::Open(path) => {
                let id = next.mount(workspace::resolve_with(&path, Some(&next.shutdown))?)?;
                next.select(id)?;
            }
            Change::Prepared(prepared) => next.install(*prepared)?,
            Change::Focus(id) => next.select(id.to_string())?,
            Change::Close(id) => {
                let id = id.to_string();
                let pos = next
                    .mounts
                    .iter()
                    .position(|m| m.meta.workspace_id == id)
                    .ok_or_else(|| RegistryError::MissingWorkspace(id.clone()))?;
                if next.mounts[pos].terminals.busy() {
                    return Err(RegistryError::Active);
                }
                let terminal = next.mounts.remove(pos).terminals;
                let slots = terminal.snapshot().reset();
                if next.active.as_ref() == Some(&id) {
                    next.active = next.mounts.first().map(|m| m.meta.workspace_id.clone());
                }
                closed = Some((
                    Closed {
                        workspace_id: id,
                        closed: true,
                        active_workspace_id: next.active.clone(),
                    },
                    (slots, terminal),
                ));
            }
        }
        next.revision += 1;
        self.disk.save(&next.saved())?;
        self.state = next;
        Ok(match closed {
            Some((c, (slots, terminal))) => {
                terminal.close();
                Mutation::Closed(c, self.snapshot(), slots)
            }
            None => Mutation::Updated(self.snapshot()),
        })
    }

    pub fn scope(&mut self, id: SafeId) -> Result<crate::WorkspaceAccess<'_>, RegistryError> {
        let id = id.to_string();
        let mount = self
            .state
            .mounts
            .iter_mut()
            .find(|m| m.meta.workspace_id == id)
            .ok_or(RegistryError::MissingWorkspace(id))?;
        mount.access(&self.state.recent)
    }
}
