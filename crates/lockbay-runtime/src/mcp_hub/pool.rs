use super::{
    McpCallRequest, McpError, McpServerSpec, McpServerSummary, McpToolInfo, client::McpStdioClient,
    config::load_specs,
};
use lockbay_core::CapMask;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

struct PooledSession {
    client: Arc<Mutex<McpStdioClient>>,
    last_used: Instant,
    idle_timeout: Duration,
    pid: u32,
}

pub struct McpHub {
    pub(super) specs: BTreeMap<String, McpServerSpec>,
    pub(super) cache: super::snapshot::Cache,
    sessions: Mutex<HashMap<String, PooledSession>>,
}

impl McpHub {
    pub fn new(specs: Vec<McpServerSpec>) -> Self {
        let mut map = BTreeMap::new();
        for spec in specs {
            map.insert(spec.id.clone(), spec);
        }
        Self {
            cache: super::snapshot::Cache::new(map.keys()),
            specs: map,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn from_data_dir(data_dir: &Path) -> Result<Self, McpError> {
        Ok(Self::new(load_specs(data_dir)?))
    }

    pub fn servers(&self) -> Vec<McpServerSummary> {
        let active = self.sessions.lock().ok();
        self.specs
            .values()
            .map(|spec| {
                let is_active = active
                    .as_ref()
                    .is_some_and(|map| map.contains_key(&spec.id));
                spec.summary(is_active)
            })
            .collect()
    }

    pub fn list_tools(
        &self,
        server_id: &str,
        cap_mask: CapMask,
    ) -> Result<Vec<McpToolInfo>, McpError> {
        check_mcp_access(cap_mask)?;
        let spec = self.require_runnable(server_id)?;
        let client_arc = self.get_or_spawn(spec)?;
        let result = {
            let mut client = client_arc
                .lock()
                .map_err(|_| McpError::Protocol("mcp client mutex poisoned".into()))?;
            client.list_tools(spec)
        };
        if should_evict(&result) {
            self.evict(server_id);
        }
        let tools = result?;
        if cap_mask.contains(CapMask::MCP_RW) {
            Ok(tools)
        } else {
            Ok(tools.into_iter().filter(|t| t.read_only).collect())
        }
    }

    pub fn call_tool(&self, req: &McpCallRequest) -> Result<Value, McpError> {
        check_mcp_access(req.cap_mask)?;
        let spec = self.require_runnable(&req.server_id)?;
        if !spec.is_tool_read_only(&req.tool_name) && !req.cap_mask.contains(CapMask::MCP_RW) {
            return Err(McpError::Forbidden(format!(
                "tool '{}/{}' is not read_only and requires MCP_RW capability",
                req.server_id, req.tool_name
            )));
        }
        let client_arc = self.get_or_spawn(spec)?;
        let result = {
            let mut client = client_arc
                .lock()
                .map_err(|_| McpError::Protocol("mcp client mutex poisoned".into()))?;
            client.call_tool(&req.tool_name, req.arguments.clone(), spec.call_timeout)
        };
        if should_evict(&result) {
            self.evict(&req.server_id);
        }
        result
    }
}

impl McpHub {
    pub fn reap_idle_at(&self, now: Instant) -> usize {
        let mut evicted = Vec::new();
        if let Ok(mut guard) = self.sessions.lock() {
            let expired: Vec<String> = guard
                .iter()
                .filter(|(_, s)| now.saturating_duration_since(s.last_used) >= s.idle_timeout)
                .map(|(id, _)| id.clone())
                .collect();
            for id in expired {
                if let Some(session) = guard.remove(&id) {
                    evicted.push(session);
                }
            }
        }
        let count = evicted.len();
        drop(evicted);
        count
    }

    pub fn shutdown(&self) {
        let drained: Vec<PooledSession> = self
            .sessions
            .lock()
            .map(|mut guard| guard.drain().map(|(_, s)| s).collect())
            .unwrap_or_default();
        drop(drained);
    }

    pub fn reap_idle(&self) -> usize {
        self.reap_idle_at(Instant::now())
    }

    pub fn active_pid(&self, server_id: &str) -> Option<u32> {
        self.sessions
            .lock()
            .ok()
            .and_then(|guard| guard.get(server_id).map(|s| s.pid))
    }

    fn require_runnable(&self, server_id: &str) -> Result<&McpServerSpec, McpError> {
        let spec = self
            .specs
            .get(server_id)
            .ok_or_else(|| McpError::NotFound(server_id.to_owned()))?;
        if !spec.is_runnable() {
            return Err(McpError::Unavailable(server_id.to_owned()));
        }
        Ok(spec)
    }

    fn get_or_spawn(&self, spec: &McpServerSpec) -> Result<Arc<Mutex<McpStdioClient>>, McpError> {
        // 先克隆客户端句柄并释放 sessions 锁再探测 is_alive，避免慢工具调用阻塞其他无关 Server。
        let existing = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| McpError::Protocol("mcp pool mutex poisoned".into()))?;
            guard.get(&spec.id).map(|s| (Arc::clone(&s.client), s.pid))
        };
        if let Some((client_arc, pid)) = existing {
            let alive = client_arc.lock().is_ok_and(|mut client| client.is_alive());
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| McpError::Protocol("mcp pool mutex poisoned".into()))?;
            if alive {
                if let Some(entry) = guard.get_mut(&spec.id)
                    && entry.pid == pid
                {
                    entry.last_used = Instant::now();
                    return Ok(client_arc);
                }
            } else if guard.get(&spec.id).is_some_and(|e| e.pid == pid) {
                guard.remove(&spec.id);
            }
        }

        let client = McpStdioClient::start(spec)?;
        let pid = client.pid();
        let arc = Arc::new(Mutex::new(client));
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| McpError::Protocol("mcp pool mutex poisoned".into()))?;
        // 并发竞态下若另一线程已拉起实例，复用已存在连接并立即回收多余实例。
        if let Some(existing) = guard.get_mut(&spec.id) {
            existing.last_used = Instant::now();
            return Ok(Arc::clone(&existing.client));
        }
        guard.insert(
            spec.id.clone(),
            PooledSession {
                client: Arc::clone(&arc),
                last_used: Instant::now(),
                idle_timeout: spec.idle_timeout,
                pid,
            },
        );
        Ok(arc)
    }

    fn evict(&self, server_id: &str) {
        let removed = self
            .sessions
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(server_id));
        drop(removed);
    }
}

impl Drop for McpHub {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn should_evict<T>(result: &Result<T, McpError>) -> bool {
    matches!(result, Err(McpError::Timeout(_) | McpError::Io(_)))
}

fn check_mcp_access(cap_mask: CapMask) -> Result<(), McpError> {
    if !cap_mask.contains(CapMask::MCP_RO) && !cap_mask.contains(CapMask::MCP_RW) {
        return Err(McpError::Forbidden(
            "process lacks MCP_RO/MCP_RW capability".into(),
        ));
    }
    Ok(())
}
