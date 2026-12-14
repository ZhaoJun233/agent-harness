use super::*;

pub struct Prepared(Mount);

impl Sessions {
    pub(super) fn install(&mut self, Prepared(mut mount): Prepared) -> Result<(), RegistryError> {
        let id = mount.meta.workspace_id.clone();
        if self.mounts.len() >= LIMIT
            || self.mounts.iter().any(|m| m.meta.workspace_id == id)
            || mount.meta.metadata_version.instance != self.instance
        {
            return Err(RegistryError::Capacity);
        }
        mount.access(&self.recent)?;
        mount.meta.metadata_version.mount = self.next_mount;
        self.next_mount += 1;
        self.mounts.push(mount);
        self.select(id)
    }
}

impl Registry {
    // Do not clone the sessions: an outstanding Git probe must not retain leases after close.
    pub fn prepare_open(
        &self,
        path: PathBuf,
    ) -> impl FnOnce() -> Result<Change, RegistryError> + use<> {
        let roots: Vec<_> = self.state.mounts.iter().map(|m| m.root.clone()).collect();
        let audit = self.state.audit.clone();
        let instance = self.state.instance.clone();
        let shutdown = self.state.shutdown.clone();
        move || {
            let root = workspace::resolve_with(&path, Some(&shutdown))?;
            if let Some(existing) = roots.iter().find(|r| r.id() == root.id()) {
                if existing.path() != root.path() {
                    return Err(RegistryError::Capacity);
                }
                return Ok(Change::Focus(
                    root.id().to_string().parse().map_err(io::Error::other)?,
                ));
            }
            if roots.len() >= LIMIT {
                return Err(RegistryError::Capacity);
            }
            let version = MetadataVersion {
                instance,
                mount: 0,
                sequence: 1,
            };
            let mount = Mount::start(root, version, audit, shutdown)?;
            Ok(Change::Prepared(Box::new(Prepared(mount))))
        }
    }

    pub fn inspection(&self) -> impl FnOnce() -> Option<Metadata> + use<> {
        let shutdown = self.state.shutdown.clone();
        let target = self
            .state
            .mounts
            .iter()
            .find(|m| Some(&m.meta.workspace_id) == self.state.active.as_ref())
            .map(|m| (m.root.clone(), m.meta.metadata_version.clone()));
        move || {
            target.map(|(root, version)| workspace::inspect_with(&root, version, Some(&shutdown)))
        }
    }

    pub fn health(&mut self, parent_pid: Option<u32>, observation: Option<Metadata>) -> Health {
        let active = self
            .state
            .mounts
            .iter_mut()
            .find(|m| Some(&m.meta.workspace_id) == self.state.active.as_ref());
        let active_workspace = active.map(|m| {
            if let Some(mut updated) = observation
                && updated.metadata_version == m.meta.metadata_version
                && updated.workspace_id == m.meta.workspace_id
                && m.access(&self.state.recent).is_ok()
            {
                updated.metadata_version.sequence += 1;
                m.meta = updated;
            }
            let mut recent_workspaces = self.state.recent.clone();
            recent_workspaces.retain(|p| p != m.root.path());
            recent_workspaces.insert(0, m.root.path().into());
            recent_workspaces.truncate(LIMIT);
            WorkspaceInfo {
                meta: m.meta.clone(),
                recent_workspaces,
            }
        });
        Health {
            status: Healthy::Ok,
            app: Product::Lockbay,
            workspaces_count: self.state.mounts.len(),
            total_active_agents: self
                .state
                .mounts
                .iter()
                .map(|m| m.terminals.counts().0)
                .sum(),
            active_workspace_id: self.state.active.clone(),
            active_workspace,
            parent_pid,
        }
    }
}
