use super::{McpError, McpHub, McpServerSummary, McpToolInfo};
use lockbay_core::CapMask;
use schemars::JsonSchema;
use serde::Serialize;
use std::{collections::BTreeMap, sync::Mutex};

#[derive(Serialize, JsonSchema)]
pub struct HubSnapshot {
    servers: Vec<Server>,
}
#[derive(Serialize, JsonSchema)]
struct Server {
    #[serde(flatten)]
    summary: McpServerSummary,
    source: &'static str,
    idle_timeout_sec: u64,
    call_timeout_sec: u64,
    read_only_tools: Vec<String>,
    cached: bool,
    cached_at: Option<String>,
}
#[derive(Default, Clone, Serialize, JsonSchema)]
pub struct ToolSnapshot {
    cached: bool,
    cached_at: Option<String>,
    tools: Vec<Tool>,
    truncated: bool,
}
#[derive(Clone, Serialize, JsonSchema)]
struct Tool {
    name: String,
    description: Option<String>,
    read_only: bool,
}
#[derive(Default)]
struct Slot {
    probing: Mutex<()>,
    value: Mutex<ToolSnapshot>,
}
pub(super) struct Cache(BTreeMap<String, Slot>);
impl Cache {
    pub(super) fn new<'a>(ids: impl Iterator<Item = &'a String>) -> Self {
        Self(ids.map(|id| (id.clone(), Slot::default())).collect())
    }
    fn slot(&self, id: &str) -> Result<&Slot, McpError> {
        self.0.get(id).ok_or_else(|| McpError::NotFound(id.into()))
    }
}
impl ToolSnapshot {
    fn project(raw: Vec<McpToolInfo>) -> Self {
        let mut truncated = raw.len() > 128;
        let tools = raw
            .into_iter()
            .take(128)
            .filter_map(|tool| {
                if tool.name.trim().is_empty()
                    || tool.name.len() > 128
                    || tool.name.chars().any(char::is_control)
                {
                    truncated = true;
                    return None;
                }
                let description = tool.description.map(|s| {
                    let n = s.floor_char_boundary(1024);
                    truncated |= n < s.len();
                    s[..n].to_owned()
                });
                Some(Tool {
                    name: tool.name,
                    description,
                    read_only: tool.read_only,
                })
            })
            .collect();
        Self {
            cached: true,
            cached_at: Some(chrono::Utc::now().to_rfc3339()),
            tools,
            truncated,
        }
    }
}
impl McpHub {
    pub fn snapshot(&self) -> HubSnapshot {
        let servers = self
            .servers()
            .into_iter()
            .map(|summary| {
                let spec = &self.specs[&summary.id];
                let value = self.cache.0[&summary.id]
                    .value
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                Server {
                    summary,
                    source: if spec.command.is_some() {
                        "mcp.d"
                    } else {
                        "config.toml"
                    },
                    idle_timeout_sec: spec.idle_timeout.as_secs(),
                    call_timeout_sec: spec.call_timeout.as_secs(),
                    read_only_tools: spec.read_only_tools.iter().cloned().collect(),
                    cached: value.cached,
                    cached_at: value.cached_at.clone(),
                }
            })
            .collect();
        HubSnapshot { servers }
    }
    pub fn cached_tools(&self, id: &str) -> Result<ToolSnapshot, McpError> {
        Ok(self
            .cache
            .slot(id)?
            .value
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone())
    }
    pub fn probe(&self, id: &str) -> Result<ToolSnapshot, McpError> {
        let slot = self.cache.slot(id)?;
        let _probe = slot
            .probing
            .try_lock()
            .map_err(|_| McpError::Unavailable(id.into()))?;
        // Desktop may inspect the complete list; this endpoint never calls a tool.
        let snapshot =
            ToolSnapshot::project(self.list_tools(id, CapMask::MCP_RO | CapMask::MCP_RW)?);
        *slot.value.lock().unwrap_or_else(|e| e.into_inner()) = snapshot.clone();
        Ok(snapshot)
    }
}
