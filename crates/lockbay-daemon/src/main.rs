mod api;
mod artifacts;
mod auth;
mod discovery;
mod edit_request;
mod events;
mod hook;
mod manual;
mod metering;
mod observability;
mod personal;
mod preview;
mod schedule_request;
mod scheduler;
mod security;
mod task_request;
mod tasks;
mod terminal;
mod watchdog;

use clap::Parser;
use lockbay_runtime::{Directory, Registry};
use std::{
    env,
    error::Error,
    io::{self, Write},
    net::Ipv4Addr,
    num::NonZeroU32,
    path::PathBuf,
};

#[derive(Parser)]
#[command(version, about = "Lockbay local daemon runtime")]
struct Options {
    #[arg(long, value_parser = ["127.0.0.1", "localhost"])]
    host: Option<String>,
    #[arg(long)]
    port: Option<u16>,
    #[arg(long)]
    workspace: Option<PathBuf>,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    ephemeral_parent_pid: Option<NonZeroU32>,
    #[arg(long)]
    allow_dev_origin: bool,
    #[arg(long)]
    print_schema: bool,
    #[arg(long)]
    meter_key_stdin: bool,
    /// Require trusted gateway activation before accepting heartbeats or new calls.
    #[arg(long, requires = "meter_key_stdin")]
    managed_gateway: bool,
}

/// 环境变量优先读取 LOCKBAY_*，未设置时回退到过渡期旧变量 HARNESS_*。
fn env_prefer(primary: &str, legacy: &str) -> Option<String> {
    env::var(primary)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| env::var(legacy).ok().filter(|v| !v.trim().is_empty()))
}

fn resolve_host(explicit: Option<String>) -> Result<String, Box<dyn Error>> {
    let host = explicit
        .or_else(|| env_prefer("LOCKBAY_HOST", "HARNESS_HOST"))
        .unwrap_or_else(|| "127.0.0.1".into());
    if matches!(host.as_str(), "127.0.0.1" | "localhost") {
        Ok(host)
    } else {
        Err(format!("invalid loopback host: {host}").into())
    }
}

fn resolve_port(explicit: Option<u16>) -> Result<u16, Box<dyn Error>> {
    if let Some(port) = explicit {
        return Ok(port);
    }
    if let Some(raw) = env_prefer("LOCKBAY_PORT", "HARNESS_PORT") {
        return Ok(raw.parse::<u16>()?);
    }
    Ok(18420)
}

fn directories(explicit: Option<PathBuf>) -> io::Result<(PathBuf, Option<PathBuf>)> {
    if let Some(data) =
        explicit.or_else(|| env_prefer("LOCKBAY_DATA_DIR", "HARNESS_DATA_DIR").map(PathBuf::from))
    {
        return Ok((data, None));
    }
    let home = env::home_dir()
        .ok_or_else(|| io::Error::other("home directory unavailable; supply --data-dir"))?;
    let legacy = if cfg!(windows) {
        env::var_os("LOCALAPPDATA")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .map(|p| p.join("AgentHarness"))
    } else {
        None
    };
    Ok((
        home.join(".lockbay"),
        Some(legacy.unwrap_or_else(|| home.join(".agent-harness"))),
    ))
}

fn main() -> Result<(), Box<dyn Error>> {
    #[cfg(unix)]
    if env::args_os()
        .nth(1)
        .is_some_and(|v| v == "--internal-pty-owner")
    {
        std::process::exit(lockbay_runtime::manual::run_pty_owner()?);
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(serve())
}

fn print_schemas() -> Result<(), Box<dyn Error>> {
    let generator = schemars::generate::SchemaSettings::draft2020_12()
        .for_serialize()
        .into_generator();
    let schemas = serde_json::json!({
        "discovery":generator.clone().into_root_schema_for::<lockbay_runtime::personal::Discovery>(),
        "servers":generator.clone().into_root_schema_for::<lockbay_runtime::personal::Servers>(),
        "jobs":generator.clone().into_root_schema_for::<lockbay_runtime::personal::Jobs>(),
        "records":generator.clone().into_root_schema_for::<lockbay_runtime::personal::Page>(),
        "memory_record":generator.clone().into_root_schema_for::<lockbay_runtime::personal::Record>(),
        "deleted_record":generator.clone().into_root_schema_for::<lockbay_runtime::personal::Deleted>(),
        "new_record":schemars::schema_for!(lockbay_runtime::personal::NewRecord),
        "health": generator.clone().into_root_schema_for::<lockbay_runtime::Health>(),
        "ws_ticket": generator.clone().into_root_schema_for::<auth::WsTicket>(),
        "snapshot": generator.clone().into_root_schema_for::<lockbay_runtime::Snapshot>(),
        "agents": generator.clone().into_root_schema_for::<lockbay_runtime::Agents>(),
        "close": generator.clone().into_root_schema_for::<lockbay_runtime::Closed>(),
        "listing": generator.clone().into_root_schema_for::<lockbay_runtime::files::Listing>(),
        "preview": generator.clone().into_root_schema_for::<lockbay_runtime::files::Preview>(),
        "written": generator.clone().into_root_schema_for::<lockbay_runtime::files::Written>(),
        "diff": generator.clone().into_root_schema_for::<lockbay_runtime::worktrees::Diff>(),
        "merged": generator.clone().into_root_schema_for::<lockbay_runtime::worktrees::Merged>(),
        "removed": generator.clone().into_root_schema_for::<lockbay_runtime::worktrees::Removed>(),
        "task": generator.clone().into_root_schema_for::<lockbay_runtime::tasks::TaskSpec>(),
        "deleted_task": generator.clone().into_root_schema_for::<lockbay_runtime::tasks::DeletedTask>(),
        "task_log": generator.clone().into_root_schema_for::<lockbay_runtime::tasks::TaskLog>(),
        "browse": generator.clone().into_root_schema_for::<lockbay_runtime::discovery::Browse>(),
        "preset": generator.clone().into_root_schema_for::<lockbay_runtime::discovery::Preset>(),
        "cdp_status": generator.clone().into_root_schema_for::<lockbay_runtime::discovery::BrowserStatus>(),
        "ports": generator.clone().into_root_schema_for::<lockbay_runtime::discovery::PortList>(),
        "preview_session": generator.clone().into_root_schema_for::<lockbay_runtime::preview::SessionInfo>(),
        "closed_session": generator.clone().into_root_schema_for::<lockbay_runtime::preview::ClosedSession>(),
        "design_note": generator.clone().into_root_schema_for::<lockbay_runtime::preview::DesignNote>(),
        "new_session": schemars::schema_for!(lockbay_runtime::preview::CreateSession),
        "new_note": schemars::schema_for!(lockbay_runtime::preview::NoteRequest),
        "killed": generator.clone().into_root_schema_for::<lockbay_runtime::manual::Killed>(),
        "approval": generator.clone().into_root_schema_for::<lockbay_runtime::manual::Approval>(),
        "schedule_state": generator.clone().into_root_schema_for::<lockbay_runtime::manual::ScheduleState>(),
        "schedule_config": schemars::schema_for!(lockbay_runtime::manual::ScheduleConfig),
        "policy_check": generator.into_root_schema_for::<lockbay_runtime::manual::CheckResult>(),
        "start": schemars::schema_for!(lockbay_runtime::manual::Start),
        "decision": schemars::schema_for!(lockbay_runtime::manual::Decision),
        "terminal_frame": schemars::schema_for!(terminal::Frame)
    });
    serde_json::to_writer_pretty(io::stdout().lock(), &schemas)?;
    Ok(())
}

async fn serve() -> Result<(), Box<dyn Error>> {
    let opts = Options::parse();
    if opts.print_schema {
        return print_schemas();
    }
    let _host = resolve_host(opts.host)?;
    let port = resolve_port(opts.port)?;
    let workspace = opts
        .workspace
        .or_else(|| env_prefer("LOCKBAY_WORKSPACE", "HARNESS_WORKSPACE").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."));
    let parent = opts.ephemeral_parent_pid.map(NonZeroU32::get);
    let watch = watchdog::Parent::open(parent)?;
    let (data, legacy) = directories(opts.data_dir)?;
    let _observability = observability::init_daemon(&data)?;
    // 先由 lockbay-store 抢占 <data_dir>/daemon.lock 单实例锁，再轮换落盘 daemon.token，
    // 最后绑定监听端口，确保端口就绪时磁盘令牌必然已是本实例最新令牌。
    let registry = Registry::start(
        &workspace,
        Directory {
            data: &data,
            legacy: legacy.as_deref(),
        },
    )
    .map_err(|err| io::Error::other(err.to_string()))?;
    let personal = lockbay_runtime::personal::Personal::open(&data)?;
    let auth =
        auth::AuthState::init(&data)?.meter_key(opts.meter_key_stdin, opts.managed_gateway)?;
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let address = listener.local_addr()?;
    writeln!(
        io::stderr().lock(),
        "lockbayd listening on http://{address}"
    )?;
    let (router, app) = api::router(
        registry,
        api::ServeConfig {
            personal,
            parent_pid: parent,
            api_port: address.port(),
            auth,
            allow_dev_origin: opts.allow_dev_origin,
        },
    );
    let maintenance = app.clone();
    let cleanup = tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            if maintenance
                .access(|registry| {
                    registry.prune_audit();
                    Ok(())
                })
                .await
                .is_err()
            {
                break;
            }
        }
    });
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            watch.shutdown().await;
            cleanup.abort();
            app.shutdown().await;
        })
        .await?;
    Ok(())
}
