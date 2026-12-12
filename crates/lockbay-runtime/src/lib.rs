mod artifacts;
pub mod discovery;
pub mod files;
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

pub use registry::{Change, Directory, Mutation, Registry, RegistryError};
pub use session::WorkspaceAccess;
pub use slots::{AgentSlot, Agents};
pub use wire::{Closed, Health, Snapshot, WorkspaceInfo};
