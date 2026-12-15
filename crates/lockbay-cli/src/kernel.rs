use crate::client::{http_agent, read_json_body, write_json};
use clap::{Args, Subcommand};
use lockbay_core::ProcessId;
use serde_json::{Value, json};
use std::{env, error::Error};

#[derive(Args)]
pub(crate) struct KernelArgs {
    /// 覆盖目标进程 ID（默认读取环境变量 LOCKBAY_PROCESS_ID）。
    #[arg(long, global = true)]
    process_id: Option<String>,
    #[command(subcommand)]
    action: KernelAction,
}

#[derive(Subcommand)]
enum KernelAction {
    Skill(SkillArgs),
    Mcp(McpArgs),
    Reap {
        #[arg(long)]
        summary: Option<String>,
        #[arg(long)]
        failed: bool,
    },
}

#[derive(Args)]
struct SkillArgs {
    #[command(subcommand)]
    action: SkillAction,
}

#[derive(Subcommand)]
enum SkillAction {
    Read { skill_id: String },
}

#[derive(Args)]
struct McpArgs {
    #[command(subcommand)]
    action: McpAction,
}

#[derive(Subcommand)]
enum McpAction {
    List {
        #[arg(long)]
        server: String,
    },
    Call {
        #[arg(long)]
        server: String,
        #[arg(long)]
        tool: String,
        #[arg(long)]
        args_json: Option<String>,
    },
}

fn resolve_proc_token() -> Result<String, Box<dyn Error>> {
    let raw = env::var("LOCKBAY_PROC_TOKEN")
        .map_err(|_| "missing LOCKBAY_PROC_TOKEN environment variable")?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("LOCKBAY_PROC_TOKEN is empty".into());
    }
    Ok(trimmed.to_owned())
}

fn resolve_proc_id(explicit: Option<String>) -> Result<ProcessId, Box<dyn Error>> {
    let raw = explicit
        .or_else(|| env::var("LOCKBAY_PROCESS_ID").ok())
        .ok_or("missing process_id (pass --process-id or set LOCKBAY_PROCESS_ID)")?;
    Ok(raw.trim().parse()?)
}

fn validate_skill_id(raw: &str) -> Result<&str, Box<dyn Error>> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("invalid skill_id".into());
    }
    Ok(trimmed)
}

pub(crate) fn run(base: &str, args: KernelArgs) -> Result<(), Box<dyn Error>> {
    let token = resolve_proc_token()?;
    let proc_id = resolve_proc_id(args.process_id)?;
    let auth = format!("Bearer {token}");
    let agent = http_agent();
    let response = match args.action {
        KernelAction::Skill(SkillArgs {
            action: SkillAction::Read { skill_id },
        }) => {
            let sid = validate_skill_id(&skill_id)?;
            agent
                .get(format!(
                    "{base}/api/kernel/processes/{proc_id}/skills/{sid}"
                ))
                .header("X-Lockbay-Client", "agent-kernel")
                .header("Authorization", &auth)
                .call()?
        }
        KernelAction::Mcp(McpArgs {
            action: McpAction::List { server },
        }) => {
            let raw = serde_json::to_vec(&json!({ "server_id": server }))?;
            agent
                .post(format!("{base}/api/kernel/processes/{proc_id}/mcp/list"))
                .header("X-Lockbay-Client", "agent-kernel")
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .send(raw.as_slice())?
        }
        KernelAction::Mcp(McpArgs {
            action:
                McpAction::Call {
                    server,
                    tool,
                    args_json,
                },
        }) => {
            let arguments: Value = match args_json {
                Some(text) => serde_json::from_str(&text)?,
                None => json!({}),
            };
            let raw = serde_json::to_vec(&json!({
                "server_id": server,
                "tool_name": tool,
                "arguments": arguments,
            }))?;
            agent
                .post(format!("{base}/api/kernel/processes/{proc_id}/mcp/call"))
                .header("X-Lockbay-Client", "agent-kernel")
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .send(raw.as_slice())?
        }
        KernelAction::Reap { summary, failed } => {
            let raw = serde_json::to_vec(&json!({
                "exit_summary": summary,
                "failed": failed,
            }))?;
            agent
                .post(format!("{base}/api/kernel/processes/{proc_id}/reap"))
                .header("X-Lockbay-Client", "agent-kernel")
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .send(raw.as_slice())?
        }
    };
    let payload = read_json_body(response)?;
    write_json(&payload)
}
