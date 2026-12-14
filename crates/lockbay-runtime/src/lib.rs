mod artifacts;
mod audit;
mod child_env;
pub mod discovery;
pub mod files;
mod git_exec;
pub mod manual;
pub mod personal;
pub mod preview;
mod pty;
mod registry;
mod session;
mod slots;
pub mod tasks;
mod wire;
mod workspace;
pub mod worktrees;

pub use artifacts::ArtifactError;

pub use registry::{Change, Mutation, Registry, RegistryError};
pub struct Directory<'a> {
    pub data: &'a std::path::Path,
    pub legacy: Option<&'a std::path::Path>,
}
pub use session::WorkspaceAccess;
pub use slots::{AgentSlot, Agents};
pub use wire::{Closed, Health, Snapshot, WorkspaceInfo};
