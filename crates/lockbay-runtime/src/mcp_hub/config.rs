use super::{
    DEFAULT_CALL_TIMEOUT_SECS, DEFAULT_IDLE_TIMEOUT_SECS, MAX_MCP_SERVERS, McpError, McpServerSpec,
};
use crate::files::sandbox::pointer;
use lockbay_core::SafeId;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::Path,
    time::Duration,
};

const MAX_CONFIG_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
struct ConfigOverlay {
    #[serde(default)]
    mcp_servers: Vec<DeclaredServer>,
}

#[derive(Deserialize)]
struct DeclaredServer {
    id: String,
    transport: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ServerDropIn {
    version: i64,
    #[serde(default = "default_true")]
    enabled: bool,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    read_only: bool,
    #[serde(default)]
    read_only_tools: Vec<String>,
    #[serde(default = "default_idle_secs")]
    idle_timeout_secs: u64,
    #[serde(default = "default_call_secs")]
    call_timeout_secs: u64,
}

fn default_true() -> bool {
    true
}

fn default_idle_secs() -> u64 {
    DEFAULT_IDLE_TIMEOUT_SECS
}

fn default_call_secs() -> u64 {
    DEFAULT_CALL_TIMEOUT_SECS
}

fn check_safe(path: &Path, expect_dir: bool, label: &str) -> Result<bool, McpError> {
    let meta = match fs::symlink_metadata(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
        res => res.map_err(|_| McpError::Config(format!("{label}: inaccessible path")))?,
    };
    if meta.is_symlink() || pointer(&meta) {
        return Err(McpError::Config(format!(
            "{label}: symlink or reparse point rejected"
        )));
    }
    if (expect_dir && !meta.is_dir()) || (!expect_dir && !meta.is_file()) {
        return Err(McpError::Config(format!("{label}: unexpected path type")));
    }
    if !expect_dir && meta.len() > MAX_CONFIG_BYTES as u64 {
        return Err(McpError::Config(format!("{label}: exceeds 64 KiB limit")));
    }
    Ok(true)
}

fn read_nofollow_utf8(path: &Path, label: &str) -> Result<Option<String>, McpError> {
    if !check_safe(path, false, label)? {
        return Ok(None);
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let mut raw = String::new();
    options
        .open(path)
        .and_then(|f| {
            f.take((MAX_CONFIG_BYTES + 1) as u64)
                .read_to_string(&mut raw)
        })
        .map_err(|_| McpError::Config(format!("{label}: unreadable UTF-8 file")))?;
    if raw.len() > MAX_CONFIG_BYTES {
        return Err(McpError::Config(format!("{label}: exceeds 64 KiB limit")));
    }
    Ok(Some(raw))
}

fn validate_drop_in(id: &str, cfg: ServerDropIn) -> Result<McpServerSpec, McpError> {
    if cfg.version != 1 {
        return Err(McpError::Config(format!("{id}: unsupported version")));
    }
    if cfg.command.trim().is_empty() {
        return Err(McpError::Config(format!("{id}: empty command")));
    }
    if !(1..=3600).contains(&cfg.idle_timeout_secs) {
        return Err(McpError::Config(format!(
            "{id}: idle_timeout_secs outside 1..=3600"
        )));
    }
    if !(1..=300).contains(&cfg.call_timeout_secs) {
        return Err(McpError::Config(format!(
            "{id}: call_timeout_secs outside 1..=300"
        )));
    }
    let read_only_tools: BTreeSet<String> = cfg
        .read_only_tools
        .into_iter()
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .collect();
    Ok(McpServerSpec {
        id: id.to_owned(),
        enabled: cfg.enabled,
        command: Some(cfg.command),
        args: cfg.args,
        read_only: cfg.read_only,
        read_only_tools,
        idle_timeout: Duration::from_secs(cfg.idle_timeout_secs),
        call_timeout: Duration::from_secs(cfg.call_timeout_secs),
    })
}

/// 兼容加载 `~/.lockbay/config.toml` 中已声明的 `mcp_servers` 与 `~/.lockbay/mcp.d/<id>.toml` 托管定义。
pub fn load_specs(data_dir: &Path) -> Result<Vec<McpServerSpec>, McpError> {
    check_safe(data_dir, true, "data directory")?;
    let mut specs: BTreeMap<String, McpServerSpec> = BTreeMap::new();
    let mut lower_ids: BTreeSet<String> = BTreeSet::new();

    if let Some(raw) = read_nofollow_utf8(&data_dir.join("config.toml"), "config.toml")? {
        let overlay: ConfigOverlay = toml::from_str(&raw)
            .map_err(|_| McpError::Config("config.toml: invalid TOML".into()))?;
        for decl in overlay.mcp_servers {
            if decl.transport != "stdio" {
                continue;
            }
            decl.id
                .parse::<SafeId>()
                .map_err(|_| McpError::Config(format!("invalid mcp server id: {}", decl.id)))?;
            if specs.len() >= MAX_MCP_SERVERS {
                return Err(McpError::Config("mcp_servers exceeds limit 64".into()));
            }
            if !lower_ids.insert(decl.id.to_ascii_lowercase()) {
                return Err(McpError::Config(format!(
                    "config.toml: duplicate mcp server id '{}'",
                    decl.id
                )));
            }
            specs.insert(
                decl.id.clone(),
                McpServerSpec {
                    id: decl.id,
                    enabled: false,
                    command: None,
                    args: Vec::new(),
                    read_only: false,
                    read_only_tools: BTreeSet::new(),
                    idle_timeout: Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS),
                    call_timeout: Duration::from_secs(DEFAULT_CALL_TIMEOUT_SECS),
                },
            );
        }
    }

    let drop_dir = data_dir.join("mcp.d");
    if check_safe(&drop_dir, true, "mcp.d")? {
        let mut seen_drop = BTreeSet::new();
        for item in fs::read_dir(&drop_dir)? {
            let file = item?.path();
            let id = file
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_suffix(".toml"))
                .ok_or_else(|| McpError::Config("mcp.d: expected <id>.toml".into()))?;
            id.parse::<SafeId>()
                .map_err(|_| McpError::Config(format!("mcp.d: invalid server id '{id}'")))?;
            let lower = id.to_ascii_lowercase();
            if !seen_drop.insert(lower.clone())
                || (lower_ids.contains(&lower) && !specs.contains_key(id))
            {
                return Err(McpError::Config(format!("mcp.d: duplicate id '{id}'")));
            }
            let raw = read_nofollow_utf8(&file, id)?
                .ok_or_else(|| McpError::Config(format!("mcp.d: missing {id}")))?;
            let cfg: ServerDropIn = toml::from_str(&raw)
                .map_err(|_| McpError::Config(format!("mcp.d/{id}.toml: invalid TOML")))?;
            let spec = validate_drop_in(id, cfg)?;
            if !specs.contains_key(id) && specs.len() >= MAX_MCP_SERVERS {
                return Err(McpError::Config("mcp.d: exceeds limit 64".into()));
            }
            specs.insert(id.to_owned(), spec);
        }
    }
    Ok(specs.into_values().collect())
}
