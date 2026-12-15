use super::InvalidAgentOsValue;
use core::{fmt, str::FromStr};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum GoalState {
    Active,
    WaitingApproval,
    WaitingInput,
    Reviewing,
    Completed,
    Failed,
    Cancelled,
}

impl GoalState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "ACTIVE",
            Self::WaitingApproval => "WAITING_APPROVAL",
            Self::WaitingInput => "WAITING_INPUT",
            Self::Reviewing => "REVIEWING",
            Self::Completed => "COMPLETED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    pub const fn can_transition_to(self, next: Self) -> bool {
        use GoalState::{
            Active, Cancelled, Completed, Failed, Reviewing, WaitingApproval, WaitingInput,
        };
        matches!(
            (self, next),
            (
                Active,
                WaitingApproval | WaitingInput | Reviewing | Completed | Failed | Cancelled
            ) | (WaitingApproval | WaitingInput, Active | Failed | Cancelled)
                | (
                    Reviewing,
                    Active | WaitingApproval | WaitingInput | Completed | Failed | Cancelled
                )
        )
    }

    pub fn transition(self, next: Self) -> Result<Self, GoalTransitionError> {
        transition_goal_state(self, next)
    }
}

impl fmt::Display for GoalState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for GoalState {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "ACTIVE" => Ok(Self::Active),
            "WAITING_APPROVAL" => Ok(Self::WaitingApproval),
            "WAITING_INPUT" => Ok(Self::WaitingInput),
            "REVIEWING" => Ok(Self::Reviewing),
            "COMPLETED" => Ok(Self::Completed),
            "FAILED" => Ok(Self::Failed),
            "CANCELLED" => Ok(Self::Cancelled),
            _ => Err(InvalidAgentOsValue::new("goal_state", raw)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("invalid goal state transition: {from} -> {to}")]
pub struct GoalTransitionError {
    pub from: GoalState,
    pub to: GoalState,
}

pub fn transition_goal_state(
    from: GoalState,
    to: GoalState,
) -> Result<GoalState, GoalTransitionError> {
    if from.can_transition_to(to) {
        Ok(to)
    } else {
        Err(GoalTransitionError { from, to })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ProcessState {
    Starting,
    Running,
    Paused,
    WaitingApproval,
    WaitingInput,
    Completed,
    Failed,
    Cancelled,
    Reaped,
}

impl ProcessState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "STARTING",
            Self::Running => "RUNNING",
            Self::Paused => "PAUSED",
            Self::WaitingApproval => "WAITING_APPROVAL",
            Self::WaitingInput => "WAITING_INPUT",
            Self::Completed => "COMPLETED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
            Self::Reaped => "REAPED",
        }
    }

    pub const fn is_live(self) -> bool {
        matches!(
            self,
            Self::Starting
                | Self::Running
                | Self::Paused
                | Self::WaitingApproval
                | Self::WaitingInput
        )
    }

    pub const fn pauses_budget_clock(self) -> bool {
        matches!(
            self,
            Self::Paused | Self::WaitingApproval | Self::WaitingInput
        )
    }

    pub const fn can_transition_to(self, next: Self) -> bool {
        use ProcessState::{
            Cancelled, Completed, Failed, Paused, Reaped, Running, Starting, WaitingApproval,
            WaitingInput,
        };
        matches!(
            (self, next),
            (Starting, Running | Failed | Cancelled)
                | (
                    Running,
                    Paused | WaitingApproval | WaitingInput | Completed | Failed | Cancelled
                )
                | (Paused, Running | Failed | Cancelled)
                | (
                    WaitingApproval | WaitingInput,
                    Running | Paused | Failed | Cancelled
                )
                | (Completed | Failed | Cancelled, Reaped)
        )
    }

    pub fn transition(self, next: Self) -> Result<Self, ProcessTransitionError> {
        transition_process_state(self, next)
    }
}

impl fmt::Display for ProcessState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ProcessState {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "STARTING" => Ok(Self::Starting),
            "RUNNING" => Ok(Self::Running),
            "PAUSED" => Ok(Self::Paused),
            "WAITING_APPROVAL" => Ok(Self::WaitingApproval),
            "WAITING_INPUT" => Ok(Self::WaitingInput),
            "COMPLETED" => Ok(Self::Completed),
            "FAILED" => Ok(Self::Failed),
            "CANCELLED" => Ok(Self::Cancelled),
            "REAPED" => Ok(Self::Reaped),
            _ => Err(InvalidAgentOsValue::new("process_state", raw)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("invalid process state transition: {from} -> {to}")]
pub struct ProcessTransitionError {
    pub from: ProcessState,
    pub to: ProcessState,
}

pub fn transition_process_state(
    from: ProcessState,
    to: ProcessState,
) -> Result<ProcessState, ProcessTransitionError> {
    if from.can_transition_to(to) {
        Ok(to)
    } else {
        Err(ProcessTransitionError { from, to })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_PROCESS: [ProcessState; 9] = [
        ProcessState::Starting,
        ProcessState::Running,
        ProcessState::Paused,
        ProcessState::WaitingApproval,
        ProcessState::WaitingInput,
        ProcessState::Completed,
        ProcessState::Failed,
        ProcessState::Cancelled,
        ProcessState::Reaped,
    ];

    const ALL_GOALS: [GoalState; 7] = [
        GoalState::Active,
        GoalState::WaitingApproval,
        GoalState::WaitingInput,
        GoalState::Reviewing,
        GoalState::Completed,
        GoalState::Failed,
        GoalState::Cancelled,
    ];

    #[test]
    fn process_state_transitions_enforce_lifecycle_and_reap_absorption() {
        use ProcessState::*;
        let legal = [
            (Starting, Running),
            (Starting, Failed),
            (Starting, Cancelled),
            (Running, Paused),
            (Running, WaitingApproval),
            (Running, WaitingInput),
            (Running, Completed),
            (Running, Failed),
            (Running, Cancelled),
            (Paused, Running),
            (Paused, Failed),
            (Paused, Cancelled),
            (WaitingApproval, Running),
            (WaitingApproval, Paused),
            (WaitingApproval, Failed),
            (WaitingApproval, Cancelled),
            (WaitingInput, Running),
            (WaitingInput, Paused),
            (WaitingInput, Failed),
            (WaitingInput, Cancelled),
            (Completed, Reaped),
            (Failed, Reaped),
            (Cancelled, Reaped),
        ];
        for from in ALL_PROCESS {
            assert_eq!(from.as_str().parse::<ProcessState>(), Ok(from));
            for to in ALL_PROCESS {
                let expected = legal.contains(&(from, to));
                assert_eq!(from.can_transition_to(to), expected, "{from} -> {to}");
                assert_eq!(
                    transition_process_state(from, to).is_ok(),
                    expected,
                    "{from} -> {to}"
                );
            }
        }
        assert!(Paused.pauses_budget_clock());
        assert!(WaitingApproval.pauses_budget_clock());
        assert!(WaitingInput.pauses_budget_clock());
        assert!(!Running.pauses_budget_clock());
        assert!(!Reaped.is_live());
    }

    #[test]
    fn goal_state_terminal_states_are_absorbing() {
        use GoalState::*;
        for state in ALL_GOALS {
            assert_eq!(state.as_str().parse::<GoalState>(), Ok(state));
        }
        for terminal in [Completed, Failed, Cancelled] {
            assert!(terminal.is_terminal());
            for target in ALL_GOALS {
                assert!(transition_goal_state(terminal, target).is_err());
            }
        }
        assert_eq!(transition_goal_state(Active, Reviewing), Ok(Reviewing));
        assert_eq!(transition_goal_state(Reviewing, Completed), Ok(Completed));
        assert!(transition_goal_state(WaitingInput, Completed).is_err());
    }
}
