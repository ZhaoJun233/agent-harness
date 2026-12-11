mod api;
mod artifacts;
mod discovery;
mod edit_request;
mod events;
mod hook;
mod manual;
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
#[command(
    version,
    about = "Lockbay local runtime (Phase 1a development transport)"
)]
struct Options {
    #[arg(long, default_value = "127.0.0.1", value_parser = ["127.0.0.1", "localhost"])]
    host: String,
    #[arg(long, default_value_t = 18420)]
    port: u16,
    #[arg(long, default_value = ".")]
    workspace: PathBuf,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    ephemeral_parent_pid: Option<NonZeroU32>,
    #[arg(long)]
    allow_dev_origin: bool,
    #[arg(long, requires = "allow_dev_origin")]
    compat_no_auth: bool,
    #[arg(long)]
    print_schema: bool,
}

fn directories(explicit: Option<PathBuf>) -> io::Result<(PathBuf, Option<PathBuf>)> {
    if let Some(data) = explicit {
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
async fn serve() -> Result<(), Box<dyn Error>> {
    let opts = Options::parse();
    if opts.print_schema {
        let generator = schemars::generate::SchemaSettings::draft2020_12()
            .for_serialize()
            .into_generator();
        let schemas = serde_json::json!({
            "health": generator.clone().into_root_schema_for::<lockbay_runtime::Health>(),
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
        return Ok(());
    }
    if !opts.compat_no_auth || !opts.allow_dev_origin {
        return Err("Phase 1a requires both --allow-dev-origin and --compat-no-auth; authenticated service is not enabled".into());
    }
    let parent = opts.ephemeral_parent_pid.map(NonZeroU32::get);
    let watch = watchdog::Parent::open(parent)?;
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, opts.port)).await?;
    let (data, legacy) = directories(opts.data_dir)?;
    let registry = Registry::start(
        &opts.workspace,
        Directory {
            data: &data,
            legacy: legacy.as_deref(),
        },
    )?;
    let address = listener.local_addr()?;
    writeln!(
        io::stderr().lock(),
        "lockbayd listening on http://{address}"
    )?;
    let (router, app) = api::router(registry, parent, address.port());
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            watch.shutdown().await;
            app.shutdown().await;
        })
        .await?;
    Ok(())
}
