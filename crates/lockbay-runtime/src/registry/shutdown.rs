use super::Registry;
use std::sync::atomic::Ordering;

impl Registry {
    pub fn prune_audit(&self) {
        self.state.audit.prune();
    }

    pub fn terminal_handles(&self) -> Vec<crate::manual::Terminals> {
        // Shutdown must not require a root lease to still be at its original path.
        self.state
            .mounts
            .iter()
            .map(|m| m.terminals.clone())
            .collect()
    }

    pub fn begin_shutdown(&self) -> Vec<crate::manual::Terminals> {
        self.state.shutdown.store(true, Ordering::Release);
        crate::git_exec::shutdown_flag().store(true, Ordering::Release);
        self.terminal_handles()
    }
}
