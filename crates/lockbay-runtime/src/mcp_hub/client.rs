use super::{
    McpError, McpServerSpec, McpToolInfo,
    stdio_io::{spawn_stderr_drain, spawn_stdout_reader},
};
use crate::{child_env, git_exec::tree};
use serde_json::{Value, json};
use std::{
    io::Write,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError},
    thread::JoinHandle,
    time::{Duration, Instant},
};

pub(super) struct McpStdioClient {
    child: Child,
    guard: tree::Guard,
    stdin: Option<ChildStdin>,
    rx: Receiver<Result<Value, String>>,
    stdout_thread: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
    next_id: u64,
    pid: u32,
}

impl McpStdioClient {
    pub(super) fn start(spec: &McpServerSpec) -> Result<Self, McpError> {
        let Some(command) = spec.command.as_deref().filter(|c| !c.trim().is_empty()) else {
            return Err(McpError::Unavailable(spec.id.clone()));
        };
        let mut cmd = Command::new(command);
        cmd.args(&spec.args)
            .env_clear()
            .envs(child_env::inherited())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        tree::prepare(&mut cmd);
        let mut child = cmd.spawn()?;
        let pid = child.id();
        let mut guard = tree::attach(&child);
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            tree::kill(&mut child, &mut guard);
            return Err(McpError::Protocol("missing stdio pipes".into()));
        };
        let (tx, rx) = mpsc::channel();
        let stdout_thread = Some(spawn_stdout_reader(stdout, tx));
        let stderr_thread = Some(spawn_stderr_drain(stderr));
        let mut client = Self {
            child,
            guard,
            stdin: Some(stdin),
            rx,
            stdout_thread,
            stderr_thread,
            next_id: 1,
            pid,
        };
        client.initialize(spec.call_timeout)?;
        Ok(client)
    }

    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    pub(super) fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn write_json(&mut self, msg: &Value) -> Result<(), McpError> {
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(McpError::Protocol("mcp stdin closed".into()));
        };
        let line = serde_json::to_string(msg)
            .map_err(|err| McpError::Protocol(format!("serialize error: {err}")))?;
        stdin.write_all(line.as_bytes())?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
        Ok(())
    }

    fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, McpError> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.write_json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))?;
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(McpError::Timeout(timeout.as_secs().max(1)));
            }
            match self.rx.recv_timeout(left) {
                Ok(Ok(msg)) => {
                    if msg.get("id").and_then(Value::as_u64) != Some(id) {
                        continue;
                    }
                    if let Some(err) = msg.get("error") {
                        return Err(McpError::Protocol(err.to_string()));
                    }
                    return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
                }
                Ok(Err(reason)) => return Err(McpError::Protocol(reason)),
                Err(RecvTimeoutError::Timeout) => {
                    return Err(McpError::Timeout(timeout.as_secs().max(1)));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(McpError::Protocol("mcp server closed stdout".into()));
                }
            }
        }
    }

    fn initialize(&mut self, timeout: Duration) -> Result<(), McpError> {
        let _ = self.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "lockbayd", "version": "0.1.0" },
            }),
            timeout,
        )?;
        self.write_json(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {},
        }))
    }

    pub(super) fn list_tools(
        &mut self,
        spec: &McpServerSpec,
    ) -> Result<Vec<McpToolInfo>, McpError> {
        let res = self.request("tools/list", json!({}), spec.call_timeout)?;
        let tools = res
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| McpError::Protocol("tools/list missing tools array".into()))?;
        let mut out = Vec::with_capacity(tools.len());
        for item in tools {
            let Some(name) = item.get("name").and_then(Value::as_str) else {
                continue;
            };
            out.push(McpToolInfo {
                name: name.to_owned(),
                description: item
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                input_schema: item.get("inputSchema").cloned(),
                // 仅信任宿主配置中的 read_only / read_only_tools，绝不盲信外部 Server 自报注解。
                read_only: spec.is_tool_read_only(name),
            });
        }
        Ok(out)
    }

    pub(super) fn call_tool(
        &mut self,
        tool_name: &str,
        arguments: Value,
        timeout: Duration,
    ) -> Result<Value, McpError> {
        self.request(
            "tools/call",
            json!({ "name": tool_name, "arguments": arguments }),
            timeout,
        )
    }

    pub(super) fn shutdown(&mut self) {
        self.stdin.take();
        tree::kill(&mut self.child, &mut self.guard);
        if let Some(handle) = self.stdout_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.stderr_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for McpStdioClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}
