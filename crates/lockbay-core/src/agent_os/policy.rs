use super::{InvalidAgentOsValue, IsolationMode, ProcessKind};
use crate::{CommandRisk, review_command};
use core::{
    fmt,
    ops::{BitAnd, BitOr},
    str::FromStr,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CapMask(u32);

impl CapMask {
    pub const NONE: Self = Self(0);
    pub const WRITE: Self = Self(1 << 0);
    pub const FORK: Self = Self(1 << 1);
    pub const PROBE: Self = Self(1 << 2);
    pub const REVIEW: Self = Self(1 << 3);
    pub const AWAIT: Self = Self(1 << 4);
    pub const REPLY: Self = Self(1 << 5);
    pub const MERGE: Self = Self(1 << 6);
    pub const REAP: Self = Self(1 << 7);
    pub const REPORT: Self = Self(1 << 8);
    pub const ASK_PARENT: Self = Self(1 << 9);
    pub const VERDICT: Self = Self(1 << 10);
    pub const SKILLS: Self = Self(1 << 11);
    pub const MCP_RO: Self = Self(1 << 12);
    pub const MCP_RW: Self = Self(1 << 13);

    const ALL_BITS: u32 = (1 << 14) - 1;

    pub const fn from_bits_truncate(bits: u32) -> Self {
        Self(bits & Self::ALL_BITS)
    }

    pub const fn bits(&self) -> u32 {
        self.0
    }

    pub const fn contains(self, required: Self) -> bool {
        (self.0 & required.0) == required.0
    }

    pub const fn is_read_only(self) -> bool {
        const MUTATING: u32 = CapMask::WRITE.0 | CapMask::MERGE.0 | CapMask::MCP_RW.0;
        (self.0 & MUTATING) == 0
    }

    pub const fn for_kind(kind: ProcessKind) -> Self {
        match kind {
            ProcessKind::Root => Self(
                Self::WRITE.0
                    | Self::FORK.0
                    | Self::PROBE.0
                    | Self::REVIEW.0
                    | Self::AWAIT.0
                    | Self::REPLY.0
                    | Self::MERGE.0
                    | Self::REAP.0
                    | Self::SKILLS.0
                    | Self::MCP_RO.0
                    | Self::MCP_RW.0,
            ),
            ProcessKind::Worker => Self(
                Self::WRITE.0
                    | Self::REPORT.0
                    | Self::ASK_PARENT.0
                    | Self::SKILLS.0
                    | Self::MCP_RO.0
                    | Self::MCP_RW.0,
            ),
            ProcessKind::Probe => {
                Self(Self::REPORT.0 | Self::ASK_PARENT.0 | Self::SKILLS.0 | Self::MCP_RO.0)
            }
            ProcessKind::Reviewer => Self(Self::VERDICT.0 | Self::SKILLS.0 | Self::MCP_RO.0),
        }
    }

    pub const fn valid_for_kind(self, kind: ProcessKind) -> bool {
        let allowed = Self::for_kind(kind).0;
        (self.0 & !allowed) == 0
    }
}

impl BitOr for CapMask {
    type Output = Self;

    fn bitor(self, rhs: Self) -> Self::Output {
        Self((self.0 | rhs.0) & Self::ALL_BITS)
    }
}

impl BitAnd for CapMask {
    type Output = Self;

    fn bitand(self, rhs: Self) -> Self::Output {
        Self(self.0 & rhs.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandDecision {
    Allow,
    RequiresApproval,
    Blocked,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    Ask,
    AcceptEdits,
    #[default]
    Auto,
    FullAccess,
}

impl PermissionMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::AcceptEdits => "accept_edits",
            Self::Auto => "auto",
            Self::FullAccess => "full_access",
        }
    }

    pub const fn requires_isolated_worktree(self) -> bool {
        matches!(self, Self::FullAccess)
    }

    pub const fn allows_isolation(self, isolation: IsolationMode) -> bool {
        !self.requires_isolated_worktree() || matches!(isolation, IsolationMode::Worktree)
    }

    pub fn evaluate_command(self, kind: ProcessKind, command: &str) -> CommandDecision {
        match review_command(command) {
            // 毁灭性命令在任何权限档位（含 FullAccess）下永久硬阻断。
            CommandRisk::Blocked => CommandDecision::Blocked,
            CommandRisk::Approval(_, _) => {
                if kind.is_read_only() {
                    CommandDecision::Blocked
                } else if matches!(self, Self::FullAccess) {
                    CommandDecision::Allow
                } else {
                    CommandDecision::RequiresApproval
                }
            }
            CommandRisk::Inspect(_) => {
                if kind.is_read_only() {
                    CommandDecision::Allow
                } else if matches!(self, Self::Ask | Self::AcceptEdits) {
                    CommandDecision::RequiresApproval
                } else {
                    CommandDecision::Allow
                }
            }
        }
    }

    pub const fn evaluate_write(
        self,
        kind: ProcessKind,
        in_reference_dir: bool,
    ) -> CommandDecision {
        if in_reference_dir || kind.is_read_only() {
            return CommandDecision::Blocked;
        }
        match self {
            Self::Ask => CommandDecision::RequiresApproval,
            Self::AcceptEdits | Self::Auto | Self::FullAccess => CommandDecision::Allow,
        }
    }
}

impl fmt::Display for PermissionMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for PermissionMode {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "ask" => Ok(Self::Ask),
            "accept_edits" => Ok(Self::AcceptEdits),
            "auto" => Ok(Self::Auto),
            "full_access" => Ok(Self::FullAccess),
            _ => Err(InvalidAgentOsValue::new("permission_mode", raw)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_cap_masks_enforce_strict_four_kind_boundaries() {
        let root = CapMask::for_kind(ProcessKind::Root);
        assert!(root.contains(CapMask::FORK | CapMask::MERGE | CapMask::REVIEW | CapMask::WRITE));
        assert!(!root.is_read_only());

        let worker = CapMask::for_kind(ProcessKind::Worker);
        assert!(worker.contains(CapMask::WRITE | CapMask::REPORT | CapMask::ASK_PARENT));
        assert!(!worker.contains(CapMask::FORK));
        assert!(!worker.contains(CapMask::MERGE));
        assert!(!worker.contains(CapMask::REVIEW));
        assert!(!worker.valid_for_kind(ProcessKind::Probe));

        for ro_kind in [ProcessKind::Probe, ProcessKind::Reviewer] {
            let mask = CapMask::for_kind(ro_kind);
            assert!(mask.is_read_only());
            assert!(mask.contains(CapMask::SKILLS | CapMask::MCP_RO));
            for forbidden in [
                CapMask::WRITE,
                CapMask::MERGE,
                CapMask::FORK,
                CapMask::MCP_RW,
            ] {
                assert!(!mask.contains(forbidden));
                assert!(!(mask | forbidden).valid_for_kind(ro_kind));
            }
        }
        assert!(CapMask::for_kind(ProcessKind::Reviewer).contains(CapMask::VERDICT));
        assert!(!CapMask::for_kind(ProcessKind::Probe).contains(CapMask::VERDICT));
        assert_eq!(CapMask::from_bits_truncate(u32::MAX).bits(), (1 << 14) - 1);
    }

    #[test]
    fn full_access_never_exempts_blocked_commands_or_readonly_boundaries() {
        let all_modes = [
            PermissionMode::Ask,
            PermissionMode::AcceptEdits,
            PermissionMode::Auto,
            PermissionMode::FullAccess,
        ];
        for mode in all_modes {
            assert_eq!(mode.as_str().parse::<PermissionMode>(), Ok(mode));
            for cmd in ["rm -rf /", "format C:", "shutdown -h now", ":(){ :|:& };:"] {
                for kind in [
                    ProcessKind::Root,
                    ProcessKind::Worker,
                    ProcessKind::Probe,
                    ProcessKind::Reviewer,
                ] {
                    assert_eq!(mode.evaluate_command(kind, cmd), CommandDecision::Blocked);
                }
            }
            assert_eq!(
                mode.evaluate_write(ProcessKind::Worker, true),
                CommandDecision::Blocked
            );
            assert_eq!(
                mode.evaluate_write(ProcessKind::Probe, false),
                CommandDecision::Blocked
            );
            assert_eq!(
                mode.evaluate_write(ProcessKind::Reviewer, false),
                CommandDecision::Blocked
            );
        }

        // FullAccess requires isolated worktree and skips routine REQUIRES_APPROVAL only for rw kinds.
        assert!(PermissionMode::FullAccess.requires_isolated_worktree());
        assert!(PermissionMode::FullAccess.allows_isolation(IsolationMode::Worktree));
        assert!(!PermissionMode::FullAccess.allows_isolation(IsolationMode::SharedReadWrite));
        assert!(!PermissionMode::Auto.requires_isolated_worktree());
        assert!(PermissionMode::Auto.allows_isolation(IsolationMode::SharedReadWrite));

        let risky = "git push origin main";
        let safe = "cargo test --workspace";
        assert_eq!(
            PermissionMode::Ask.evaluate_command(ProcessKind::Worker, safe),
            CommandDecision::RequiresApproval
        );
        assert_eq!(
            PermissionMode::AcceptEdits.evaluate_command(ProcessKind::Worker, safe),
            CommandDecision::RequiresApproval
        );
        assert_eq!(
            PermissionMode::Auto.evaluate_command(ProcessKind::Worker, safe),
            CommandDecision::Allow
        );
        assert_eq!(
            PermissionMode::Auto.evaluate_command(ProcessKind::Worker, risky),
            CommandDecision::RequiresApproval
        );
        assert_eq!(
            PermissionMode::FullAccess.evaluate_command(ProcessKind::Worker, risky),
            CommandDecision::Allow
        );
        assert_eq!(
            PermissionMode::FullAccess.evaluate_command(ProcessKind::Probe, risky),
            CommandDecision::Blocked
        );
        assert_eq!(
            PermissionMode::Ask.evaluate_write(ProcessKind::Worker, false),
            CommandDecision::RequiresApproval
        );
        assert_eq!(
            PermissionMode::AcceptEdits.evaluate_write(ProcessKind::Worker, false),
            CommandDecision::Allow
        );
    }
}
