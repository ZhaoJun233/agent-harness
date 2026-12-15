mod client;
mod config;
mod pool;
mod snapshot;
pub use snapshot::{HubSnapshot, ToolSnapshot};
mod stdio_io;

use lockbay_core::CapMask;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeSet, io, time::Duration};

pub use config::load_specs;
pub use pool::McpHub;

pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 300;
pub const DEFAULT_CALL_TIMEOUT_SECS: u64 = 30;
pub const MAX_MCP_SERVERS: usize = 64;

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("mcp server not found: '{0}'")]
    NotFound(String),
    #[error("mcp server disabled or not runnable: '{0}'")]
    Unavailable(String),
    #[error("mcp capability denied: {0}")]
    Forbidden(String),
    #[error("mcp configuration invalid: {0}")]
    Config(String),
    #[error("mcp protocol error: {0}")]
    Protocol(String),
    #[error("mcp call timed out after {0}s")]
    Timeout(u64),
    #[error(transparent)]
    Io(#[from] io::Error),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpServerSpec {
    pub id: String,
    pub enabled: bool,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub read_only: bool,
    pub read_only_tools: BTreeSet<String>,
    pub idle_timeout: Duration,
    pub call_timeout: Duration,
}

impl McpServerSpec {
    pub fn is_runnable(&self) -> bool {
        self.enabled
            && self
                .command
                .as_deref()
                .is_some_and(|c| !c.trim().is_empty())
    }

    pub fn is_tool_read_only(&self, tool_name: &str) -> bool {
        self.read_only || self.read_only_tools.contains(tool_name)
    }

    pub fn summary(&self, active: bool) -> McpServerSummary {
        McpServerSummary {
            id: self.id.clone(),
            enabled: self.enabled,
            runnable: self.is_runnable(),
            read_only: self.read_only,
            active,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpServerSummary {
    pub id: String,
    pub enabled: bool,
    pub runnable: bool,
    pub read_only: bool,
    pub active: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpToolInfo {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Option<Value>,
    pub read_only: bool,
}

#[derive(Clone, Debug)]
pub struct McpCallRequest {
    pub server_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub cap_mask: CapMask,
}
