use schemars::JsonSchema;
use serde::Serialize;

#[derive(Clone, Serialize, JsonSchema)]
pub struct AgentSlot {
    pub agent_id: String,
    pub status: &'static str,
    pub pid: Option<u32>,
    pub current_task_id: Option<String>,
    pub preset_id: &'static str,
    pub worktree_id: Option<String>,
    pub worktree_path: Option<String>,
    pub last_error: Option<String>,
}

impl AgentSlot {
    fn idle(agent_id: String) -> Self {
        Self {
            agent_id,
            status: "IDLE",
            pid: None,
            current_task_id: None,
            preset_id: "shell",
            worktree_id: None,
            worktree_path: None,
            last_error: None,
        }
    }
}

#[derive(Clone, Serialize, JsonSchema)]
pub struct Agents {
    pub orchestrator_running: bool,
    pub auto_fix_enabled: bool,
    pub agents: Vec<AgentSlot>,
}

impl Default for Agents {
    fn default() -> Self {
        Self {
            orchestrator_running: false,
            auto_fix_enabled: true,
            agents: (1..=4)
                .map(|n| AgentSlot::idle(format!("agent-{n}")))
                .collect(),
        }
    }
}

impl Agents {
    pub(super) fn reset(self) -> Vec<AgentSlot> {
        self.agents
            .into_iter()
            .map(|s| AgentSlot::idle(s.agent_id))
            .collect()
    }
}
