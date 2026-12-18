mod config;
mod crash_report;
mod memory;
mod permissions;
mod ui_defaults;
use chrono::{DateTime, SecondsFormat, Utc};
pub use crash_report::{install_daemon_panic_hook, sanitize_log_field, with_caught_unwind};
pub(crate) use memory::private_database;
pub use memory::{Deleted, MemoryError, NewRecord, Page, Record};
pub use permissions::{ensure_private_dir, write_restricted_file, write_restricted_token};
use schemars::JsonSchema;
use serde::Serialize;
use std::{io, path::Path};
pub use ui_defaults::{DefaultsPatch, PresetDefaultOverride, UiDefaults, UiDefaultsError};

#[derive(Clone, Serialize, JsonSchema)]
pub struct Agent {
    pub id: String,
    pub preset_id: String,
    pub source: &'static str,
    pub available: bool,
}
#[derive(Serialize, JsonSchema)]
pub struct Discovery {
    pub agents: Vec<Agent>,
}
#[derive(Clone, Serialize, JsonSchema)]
pub struct Server {
    pub id: String,
    pub transport: &'static str,
    pub status: &'static str,
}
#[derive(Serialize, JsonSchema)]
pub struct Servers {
    pub servers: Vec<Server>,
}
#[derive(Clone, Serialize, JsonSchema)]
pub struct Job {
    pub id: String,
    pub cron: String,
    pub action: &'static str,
    pub enabled: bool,
    pub mode: &'static str,
    pub next_at: Option<String>,
}
#[derive(Serialize, JsonSchema)]
pub struct Jobs {
    pub as_of: String,
    pub jobs: Vec<Job>,
}

fn time(now: DateTime<Utc>) -> String {
    now.to_rfc3339_opts(SecondsFormat::Secs, true)
}

pub struct Personal {
    data_dir: std::path::PathBuf,
    defaults_lock: std::sync::Mutex<()>,
    settings: config::Settings,
    memory: Option<std::sync::Mutex<lockbay_store::memory::Memory>>,
}
impl Personal {
    pub fn open(root: &Path) -> io::Result<Self> {
        let settings = config::load(root)?;
        let memory = settings
            .memory_limit
            .map(|_| memory::open(root))
            .transpose()?
            .map(std::sync::Mutex::new);
        Ok(Self {
            settings,
            memory,
            data_dir: root.to_owned(),
            defaults_lock: std::sync::Mutex::new(()),
        })
    }
    pub fn discover(&self) -> Discovery {
        let presets = crate::discovery::cli_presets();
        let mut agents = self.settings.profiles.clone();
        for preset in presets
            .iter()
            .filter(|preset| matches!(preset.preset_id, "claude" | "codex" | "gemini"))
        {
            for profile in agents
                .iter_mut()
                .filter(|entry| entry.preset_id == preset.preset_id)
            {
                profile.available = preset.available;
            }
            agents.push(Agent {
                id: preset.preset_id.into(),
                preset_id: preset.preset_id.into(),
                source: "builtin",
                available: preset.available,
            });
        }
        agents.sort_by(|left, right| left.id.cmp(&right.id));
        Discovery { agents }
    }
    pub fn servers(&self) -> Servers {
        Servers {
            servers: self.settings.servers.clone(),
        }
    }
    pub fn preview(&self, now: DateTime<Utc>) -> Jobs {
        let jobs = self
            .settings
            .jobs
            .iter()
            .map(|(template, daily)| {
                let mut job = template.clone();
                if job.enabled {
                    job.next_at = daily
                        .next(now.timestamp())
                        .and_then(|ts| DateTime::from_timestamp(ts, 0))
                        .map(time);
                }
                job
            })
            .collect();
        Jobs {
            as_of: time(now),
            jobs,
        }
    }
    pub fn jobs(&self) -> Jobs {
        self.preview(Utc::now())
    }
}
