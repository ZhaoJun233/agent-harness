use crate::{
    Agents, RegistryError,
    wire::{Metadata, MetadataVersion, WorkspaceInfo},
    workspace,
};
use lockbay_store::{WorkspaceLease, WorkspaceRoot};
use std::{io, path::Path, sync::Arc};

#[derive(Clone)]
pub(crate) struct Mount {
    pub(crate) terminals: crate::manual::Terminals,
    pub(crate) root: WorkspaceRoot,
    pub(crate) meta: Metadata,
    lease: Arc<WorkspaceLease>,
}
impl Mount {
    pub(crate) fn start(
        root: WorkspaceRoot,
        version: MetadataVersion,
    ) -> Result<Self, RegistryError> {
        let lease = Arc::new(
            WorkspaceLease::acquire(Path::new(root.path())).map_err(|e| {
                if e.kind() == io::ErrorKind::WouldBlock {
                    RegistryError::Busy(root.path().into())
                } else {
                    RegistryError::Io(e)
                }
            })?,
        );
        crate::tasks::recover(Path::new(root.path())).map_err(io::Error::other)?;
        Ok(Self {
            terminals: Default::default(),
            meta: workspace::inspect(&root, version),
            root,
            lease,
        })
    }
    pub(crate) fn access<'a>(
        &'a mut self,
        recent: &'a [String],
    ) -> Result<WorkspaceAccess<'a>, RegistryError> {
        if !self.lease.still_at(Path::new(self.root.path())) {
            return Err(io::Error::other("workspace root identity changed").into());
        }
        Ok(WorkspaceAccess {
            mount: self,
            recent,
        })
    }
}
pub struct WorkspaceAccess<'a> {
    mount: &'a mut Mount,
    recent: &'a [String],
}
impl WorkspaceAccess<'_> {
    pub fn root(&self) -> &Path {
        Path::new(self.mount.root.path())
    }
    pub fn agents(&self) -> Agents {
        self.mount.terminals.snapshot()
    }
    pub fn terminals(&self) -> crate::manual::Terminals {
        self.mount.terminals.clone()
    }
    pub fn refresh(&mut self) -> WorkspaceInfo {
        let mut v = self.mount.meta.metadata_version.clone();
        v.sequence += 1;
        self.mount.meta = workspace::inspect(&self.mount.root, v);
        WorkspaceInfo {
            meta: self.mount.meta.clone(),
            recent_workspaces: self.recent.to_vec(),
        }
    }
}
