use super::AgentOsKernel;
use std::collections::HashSet;
impl AgentOsKernel {
    /// Count live handles across all workspaces, including in-flight reservations once.
    pub fn active_counts(&self) -> (usize, usize) {
        let mut goals = HashSet::new();
        let mut processes = HashSet::new();
        for (pid, gid) in self.inner.spawning.reservations() {
            goals.insert(gid);
            processes.insert(pid);
        }
        let roots: Vec<_> = self
            .inner
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(id, r)| (id.clone(), r.clone()))
            .collect();
        for (gid, handle) in roots {
            let root = handle.lock().unwrap_or_else(|e| e.into_inner());
            goals.insert(gid);
            processes.insert(root.process_id.clone());
        }
        for handle in self.inner.children.all_handles() {
            let child = handle.lock().unwrap_or_else(|e| e.into_inner());
            goals.insert(child.goal_id.clone());
            processes.insert(child.process_id.clone());
        }
        (goals.len(), processes.len())
    }
}
