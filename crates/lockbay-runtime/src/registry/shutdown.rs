use super::Registry;

impl Registry {
    pub fn close_terminals(&self) {
        // Shutdown must not require a root lease to still be at its original path.
        for mount in &self.state.mounts {
            mount.terminals.close();
        }
    }
}
