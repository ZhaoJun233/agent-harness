use lockbay_core::{
    CapMask, CommandDecision, GoalId, IsolationMode, PermissionMode, ProcessId, ProcessKind,
    ProcessState, transition_process_state,
};
use proptest::prelude::*;

proptest! {
    #[test]
    fn goal_and_process_ids_match_safe_id_contract(raw in "[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}") {
        let upper = raw.to_ascii_uppercase();
        let is_reserved = matches!(
            upper.as_str(),
            "CON" | "PRN" | "AUX" | "NUL"
                | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
                | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
        );
        if !is_reserved {
            let gid: GoalId = raw.parse()?;
            let pid: ProcessId = raw.parse()?;
            prop_assert_eq!(gid.as_str(), raw.as_str());
            prop_assert_eq!(pid.as_str(), raw.as_str());
        }
    }

    #[test]
    fn cap_mask_truncation_and_readonly_invariants_hold(raw in any::<u32>()) {
        let mask = CapMask::from_bits_truncate(raw);
        let ro_probe = mask & CapMask::for_kind(ProcessKind::Probe);
        let ro_reviewer = mask & CapMask::for_kind(ProcessKind::Reviewer);
        prop_assert!(ro_probe.valid_for_kind(ProcessKind::Probe));
        prop_assert!(ro_probe.is_read_only());
        prop_assert!(ro_reviewer.valid_for_kind(ProcessKind::Reviewer));
        prop_assert!(ro_reviewer.is_read_only());
    }
}

#[test]
fn permission_modes_preserve_blocked_hard_stops_and_worktree_requirement() {
    let modes = [
        PermissionMode::Ask,
        PermissionMode::AcceptEdits,
        PermissionMode::Auto,
        PermissionMode::FullAccess,
    ];
    let kinds = [
        ProcessKind::Root,
        ProcessKind::Worker,
        ProcessKind::Probe,
        ProcessKind::Reviewer,
    ];
    for mode in modes {
        for kind in kinds {
            assert_eq!(
                mode.evaluate_command(kind, "sh -c 'rm -rf /'"),
                CommandDecision::Blocked
            );
            assert_eq!(
                mode.evaluate_command(kind, "dd if=/dev/zero of=/dev/sda"),
                CommandDecision::Blocked
            );
            assert_eq!(mode.evaluate_write(kind, true), CommandDecision::Blocked);
        }
    }
    assert!(PermissionMode::FullAccess.allows_isolation(IsolationMode::Worktree));
    assert!(!PermissionMode::FullAccess.allows_isolation(IsolationMode::SharedReadOnly));
    assert!(!PermissionMode::FullAccess.allows_isolation(IsolationMode::SharedReadWrite));
    assert!(transition_process_state(ProcessState::Completed, ProcessState::Reaped).is_ok());
    assert!(transition_process_state(ProcessState::Reaped, ProcessState::Running).is_err());
}
