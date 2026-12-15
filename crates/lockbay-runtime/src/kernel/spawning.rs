use crate::artifacts::{ArtifactError as E, Result};
use lockbay_core::{GoalId, ProcessId};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

type SpawnMap = HashMap<ProcessId, (GoalId, bool)>;

/// 原子追踪在途派生进程 `(ProcessId -> (GoalId, is_child))`，同时杜绝并发超额与 GC 误删。
#[derive(Default)]
pub(super) struct SpawningSet(Arc<Mutex<SpawnMap>>);

pub(super) struct SpawnReservation {
    set: Arc<Mutex<SpawnMap>>,
    proc_id: ProcessId,
}

impl Drop for SpawnReservation {
    fn drop(&mut self) {
        self.set
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.proc_id);
    }
}

impl SpawningSet {
    pub(super) fn reserve_root(&self, proc_id: ProcessId, goal_id: GoalId) -> SpawnReservation {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(proc_id.clone(), (goal_id, false));
        SpawnReservation {
            set: Arc::clone(&self.0),
            proc_id,
        }
    }

    pub(super) fn try_reserve_child(
        &self,
        proc_id: ProcessId,
        goal_id: GoalId,
        live_children: &HashSet<ProcessId>,
        max_children: usize,
    ) -> Result<SpawnReservation> {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let in_flight = map
            .iter()
            .filter(|(pid, (gid, is_child))| {
                *gid == goal_id && *is_child && !live_children.contains(*pid)
            })
            .count();
        if live_children.len().saturating_add(in_flight) >= max_children {
            return Err(E::Conflict(format!(
                "Maximum concurrent child processes per goal ({max_children}) reached"
            )));
        }
        map.insert(proc_id.clone(), (goal_id, true));
        Ok(SpawnReservation {
            set: Arc::clone(&self.0),
            proc_id,
        })
    }

    pub(super) fn reservations(&self) -> Vec<(ProcessId, GoalId)> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(pid, (gid, _))| (pid.clone(), gid.clone()))
            .collect()
    }
    pub(super) fn snapshot(&self) -> Vec<ProcessId> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawning_set_enforces_concurrent_child_quota_atomically() {
        let set = SpawningSet::default();
        let gid: GoalId = "goal-quota1".parse().unwrap_or_else(|_| unreachable!());
        let other: GoalId = "goal-quota2".parse().unwrap_or_else(|_| unreachable!());
        let empty = HashSet::new();

        let r1 = set.try_reserve_child(
            "proc-c1".parse().unwrap_or_else(|_| unreachable!()),
            gid.clone(),
            &empty,
            2,
        );
        let r2 = set.try_reserve_child(
            "proc-c2".parse().unwrap_or_else(|_| unreachable!()),
            gid.clone(),
            &empty,
            2,
        );
        assert!(r1.is_ok());
        assert!(r2.is_ok());
        let r3 = set.try_reserve_child(
            "proc-c3".parse().unwrap_or_else(|_| unreachable!()),
            gid.clone(),
            &empty,
            2,
        );
        assert!(matches!(r3, Err(E::Conflict(_))));
        // 不同 Goal 独立计数。
        let r_other = set.try_reserve_child(
            "proc-o1".parse().unwrap_or_else(|_| unreachable!()),
            other,
            &empty,
            2,
        );
        assert!(r_other.is_ok());
        // 释放一个名额后可继续预留。
        drop(r1);
        let r4 = set.try_reserve_child(
            "proc-c4".parse().unwrap_or_else(|_| unreachable!()),
            gid,
            &empty,
            2,
        );
        assert!(r4.is_ok());
    }
}
