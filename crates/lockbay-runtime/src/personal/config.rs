use super::{Agent, Job, Server};
use lockbay_core::{Daily, SafeId};
use serde::Deserialize;
mod source;
use source::{Source, check, invalid, read};
use std::{collections::BTreeSet, fs, io, path::Path};
use toml::Spanned;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    version: Spanned<i64>,
    #[serde(default)]
    memory_enabled: bool,
    #[serde(default)]
    mcp_servers: Vec<ServerConfig>,
    #[serde(default)]
    schedules: Vec<Schedule>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ServerConfig {
    id: Spanned<String>,
    transport: Spanned<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Schedule {
    id: Spanned<String>,
    action: Spanned<String>,
    cron: Spanned<String>,
    #[serde(default)]
    enabled: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    version: Spanned<i64>,
    memory_max_bytes: Option<Spanned<i64>>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    version: Spanned<i64>,
    preset_id: Spanned<String>,
}

pub(super) struct Settings {
    pub(super) memory_limit: Option<usize>,
    pub(super) profiles: Vec<Agent>,
    pub(super) servers: Vec<Server>,
    pub(super) jobs: Vec<(Job, Daily)>,
}

pub(super) fn read_defaults(path: &Path) -> io::Result<Option<super::UiDefaults>> {
    read(path, "ui-defaults.toml")?
        .map(|s| s.parse())
        .transpose()
}

fn unique(ids: &mut BTreeSet<String>, id: &str) -> Result<(), &'static str> {
    id.parse::<SafeId>().map_err(|_| "invalid or reserved ID")?;
    if !ids.insert(id.to_ascii_lowercase()) {
        return Err("duplicate or builtin ID");
    }
    Ok(())
}

fn profiles(path: &Path) -> io::Result<Vec<Agent>> {
    let mut entries = Vec::new();
    if !check(path, true, "agents.d")? {
        return Ok(entries);
    }
    let bad = || invalid("agents.d");
    let mut ids = ["claude", "codex", "gemini", "shell", "custom"]
        .map(String::from)
        .into();
    for item in fs::read_dir(path).map_err(|_| bad())? {
        let file = item.map_err(|_| bad())?.path();
        let id = file
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".toml"))
            .ok_or_else(|| invalid("agents.d: expected ID.toml"))?;
        if entries.len() >= 64 {
            return Err(invalid("agents.d: profile limit 64"));
        }
        unique(&mut ids, id).map_err(|rule| invalid(&format!("agents.d: {rule}")))?;
        let source = read(&file, "agents.d")?.ok_or_else(bad)?;
        let profile: Profile = source.parse()?;
        source.version(&profile.version)?;
        if !matches!(
            profile.preset_id.get_ref().as_str(),
            "claude" | "codex" | "gemini"
        ) {
            return Err(source.rule(&profile.preset_id, "unsupported preset_id"));
        }
        entries.push(Agent {
            id: id.into(),
            preset_id: profile.preset_id.into_inner(),
            source: "profile",
            available: false,
        });
    }
    Ok(entries)
}

pub(super) fn load(root: &Path) -> io::Result<Settings> {
    check(root, true, "data directory")?;
    let source = read(&root.join("config.toml"), "config.toml")?.unwrap_or_else(Source::defaults);
    let config: Config = source.parse()?;
    source.version(&config.version)?;
    let mut limit = 2048;
    if let Some(policy_source) = read(&root.join("policy.toml"), "policy.toml")? {
        let policy: Policy = policy_source.parse()?;
        policy_source.version(&policy.version)?;
        if let Some(bytes) = policy.memory_max_bytes {
            limit = usize::try_from(*bytes.get_ref())
                .ok()
                .filter(|value| (1..=2048).contains(value))
                .ok_or_else(|| policy_source.rule(&bytes, "memory_max_bytes outside 1..2048"))?;
        }
    }
    if let Some(extra) = config.mcp_servers.get(64) {
        return Err(source.rule(&extra.id, "mcp_servers limit 64"));
    }
    if let Some(extra) = config.schedules.get(64) {
        return Err(source.rule(&extra.id, "schedules limit 64"));
    }
    let mut ids = BTreeSet::new();
    let mut servers = Vec::new();
    for server in config.mcp_servers {
        if server.transport.get_ref() != "stdio" {
            return Err(source.rule(&server.transport, "unsupported transport"));
        }
        unique(&mut ids, server.id.get_ref()).map_err(|rule| source.rule(&server.id, rule))?;
        servers.push(Server {
            id: server.id.into_inner(),
            transport: "stdio",
            status: "DECLARED",
        });
    }
    servers.sort_by(|left, right| left.id.cmp(&right.id));
    let mut jobs = Vec::new();
    ids.clear();
    for schedule in config.schedules {
        if schedule.action.get_ref() != "discover" {
            return Err(source.rule(&schedule.action, "unsupported schedule action"));
        }
        unique(&mut ids, schedule.id.get_ref()).map_err(|rule| source.rule(&schedule.id, rule))?;
        let time = Daily::parse(schedule.cron.get_ref())
            .ok_or_else(|| source.rule(&schedule.cron, "invalid daily UTC cron"))?;
        jobs.push((
            Job {
                id: schedule.id.into_inner(),
                cron: schedule.cron.into_inner(),
                action: "discover",
                enabled: schedule.enabled,
                mode: "PREVIEW",
                next_at: None,
            },
            time,
        ));
    }
    jobs.sort_by(|left, right| left.0.id.cmp(&right.0.id));
    Ok(Settings {
        profiles: profiles(&root.join("agents.d"))?,
        servers,
        jobs,
        memory_limit: config.memory_enabled.then_some(limit),
    })
}
