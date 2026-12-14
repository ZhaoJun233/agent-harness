use super::Registry;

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
}
