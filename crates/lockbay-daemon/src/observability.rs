use std::{env, io, path::Path};
use tracing_appender::{
    non_blocking::WorkerGuard,
    rolling::{RollingFileAppender, Rotation},
};
use tracing_subscriber::EnvFilter;

const DEFAULT_LEVEL: &str = "info";
const DEFAULT_RETENTION: usize = 7;
const MIN_RETENTION: usize = 1;
const MAX_RETENTION: usize = 90;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LogFormat {
    Text,
    Json,
}

impl LogFormat {
    fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Json => "json",
        }
    }
}

struct LogConfig {
    filter: Option<EnvFilter>,
    format: LogFormat,
    retention: usize,
}

pub(crate) struct ObservabilityGuard {
    _worker: Option<WorkerGuard>,
}

fn invalid_env(name: &str, detail: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("invalid {name}: {detail}"),
    )
}

fn parse_level(raw: Result<String, env::VarError>) -> io::Result<&'static str> {
    match raw {
        Err(env::VarError::NotPresent) => Ok(DEFAULT_LEVEL),
        Err(env::VarError::NotUnicode(_)) => Err(invalid_env("LOCKBAY_LOG_LEVEL", "non-UTF-8")),
        Ok(val) => match val.trim().to_ascii_lowercase().as_str() {
            "error" => Ok("error"),
            "warn" => Ok("warn"),
            "info" => Ok("info"),
            "debug" => Ok("debug"),
            "trace" => Ok("trace"),
            "off" => Ok("off"),
            _ => Err(invalid_env(
                "LOCKBAY_LOG_LEVEL",
                "expected error|warn|info|debug|trace|off",
            )),
        },
    }
}

fn parse_format(raw: Result<String, env::VarError>) -> io::Result<LogFormat> {
    match raw {
        Err(env::VarError::NotPresent) => Ok(LogFormat::Text),
        Err(env::VarError::NotUnicode(_)) => Err(invalid_env("LOCKBAY_LOG_FORMAT", "non-UTF-8")),
        Ok(val) => match val.trim().to_ascii_lowercase().as_str() {
            "text" => Ok(LogFormat::Text),
            "json" => Ok(LogFormat::Json),
            _ => Err(invalid_env("LOCKBAY_LOG_FORMAT", "expected text|json")),
        },
    }
}

fn parse_retention(raw: Result<String, env::VarError>) -> io::Result<usize> {
    match raw {
        Err(env::VarError::NotPresent) => Ok(DEFAULT_RETENTION),
        Err(env::VarError::NotUnicode(_)) => Err(invalid_env("LOCKBAY_LOG_RETENTION", "non-UTF-8")),
        Ok(val) => val
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|n| (MIN_RETENTION..=MAX_RETENTION).contains(n))
            .ok_or_else(|| invalid_env("LOCKBAY_LOG_RETENTION", "expected integer in 1..=90")),
    }
}

fn parse_config_from<F>(get: F) -> io::Result<LogConfig>
where
    F: Fn(&str) -> Result<String, env::VarError>,
{
    let level = parse_level(get("LOCKBAY_LOG_LEVEL"))?;
    let format = parse_format(get("LOCKBAY_LOG_FORMAT"))?;
    let retention = parse_retention(get("LOCKBAY_LOG_RETENTION"))?;
    let filter = match get("RUST_LOG") {
        Err(env::VarError::NotPresent) => {
            if level == "off" {
                None
            } else {
                Some(
                    EnvFilter::try_new(level)
                        .map_err(|e| invalid_env("LOCKBAY_LOG_LEVEL", &e.to_string()))?,
                )
            }
        }
        Err(env::VarError::NotUnicode(_)) => return Err(invalid_env("RUST_LOG", "non-UTF-8")),
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(invalid_env("RUST_LOG", "empty directive"));
            }
            Some(EnvFilter::try_new(trimmed).map_err(|e| invalid_env("RUST_LOG", &e.to_string()))?)
        }
    };
    Ok(LogConfig {
        filter,
        format,
        retention,
    })
}

pub(super) fn log_settings() -> io::Result<(&'static str, &'static str, usize)> {
    Ok((
        parse_level(env::var("LOCKBAY_LOG_LEVEL"))?,
        parse_format(env::var("LOCKBAY_LOG_FORMAT"))?.as_str(),
        parse_retention(env::var("LOCKBAY_LOG_RETENTION"))?,
    ))
}
fn build_file_appender(logs_dir: &Path, retention: usize) -> io::Result<RollingFileAppender> {
    lockbay_runtime::personal::ensure_private_dir(logs_dir)?;
    RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix("lockbayd")
        .filename_suffix("log")
        .max_log_files(retention)
        .build(logs_dir)
        .map_err(io::Error::other)
}

/// 校验日志环境变量（非法值启动期 fail-fast）、安装私密崩溃报告钩子并启动纯文件按日轮转日志。
pub(crate) fn init_daemon(data_dir: &Path) -> io::Result<ObservabilityGuard> {
    let cfg = parse_config_from(|name| env::var(name))?;
    let logs_dir = data_dir.join("logs");
    lockbay_runtime::personal::install_daemon_panic_hook(&logs_dir);
    let Some(filter) = cfg.filter else {
        return Ok(ObservabilityGuard { _worker: None });
    };
    let Ok(appender) = build_file_appender(&logs_dir, cfg.retention) else {
        return Ok(ObservabilityGuard { _worker: None });
    };
    let (writer, guard) = tracing_appender::non_blocking(appender);
    let installed = match cfg.format {
        LogFormat::Text => tracing_subscriber::fmt()
            .with_writer(writer)
            .with_ansi(false)
            .with_env_filter(filter)
            .try_init()
            .is_ok(),
        LogFormat::Json => tracing_subscriber::fmt()
            .json()
            .with_writer(writer)
            .with_ansi(false)
            .with_env_filter(filter)
            .try_init()
            .is_ok(),
    };
    if !installed {
        return Ok(ObservabilityGuard { _worker: None });
    }
    tracing::info!(
        format = cfg.format.as_str(),
        retention = cfg.retention,
        "lockbayd logging initialized"
    );
    Ok(ObservabilityGuard {
        _worker: Some(guard),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn eval(pairs: &[(&str, &str)]) -> io::Result<LogConfig> {
        let map: HashMap<&str, &str> = pairs.iter().copied().collect();
        parse_config_from(|k| {
            map.get(k)
                .map(|v| (*v).to_owned())
                .ok_or(env::VarError::NotPresent)
        })
    }

    #[test]
    fn defaults_and_valid_overrides_succeed() -> io::Result<()> {
        let def = eval(&[])?;
        assert!(def.filter.is_some());
        assert_eq!(def.format, LogFormat::Text);
        assert_eq!(def.retention, 7);

        let off = eval(&[("LOCKBAY_LOG_LEVEL", "off")])?;
        assert!(off.filter.is_none());

        let custom = eval(&[
            ("RUST_LOG", "lockbay_daemon=debug,warn"),
            ("LOCKBAY_LOG_LEVEL", "off"),
            ("LOCKBAY_LOG_FORMAT", "JSON"),
            ("LOCKBAY_LOG_RETENTION", "30"),
        ])?;
        assert!(custom.filter.is_some());
        assert_eq!(custom.format, LogFormat::Json);
        assert_eq!(custom.retention, 30);
        Ok(())
    }

    #[test]
    fn invalid_env_vars_fail_fast() {
        for case in [
            vec![("LOCKBAY_LOG_LEVEL", "verbose")],
            vec![("LOCKBAY_LOG_LEVEL", "")],
            vec![("LOCKBAY_LOG_FORMAT", "yaml")],
            vec![("LOCKBAY_LOG_RETENTION", "0")],
            vec![("LOCKBAY_LOG_RETENTION", "91")],
            vec![("LOCKBAY_LOG_RETENTION", "abc")],
            vec![("RUST_LOG", "")],
            vec![("RUST_LOG", "lockbay_daemon=notalevel")],
            vec![("RUST_LOG", "[unclosed")],
        ] {
            let res = eval(&case);
            assert!(res.is_err(), "expected fail-fast for {case:?}");
        }
    }

    #[test]
    fn file_appender_creates_daily_log_and_rejects_symlink_dir() -> io::Result<()> {
        let root = std::env::temp_dir().join(format!("lockbay-obs-test-{}", uuid::Uuid::new_v4()));
        let logs = root.join("logs");
        let appender = build_file_appender(&logs, 7)?;
        let (mut writer, _guard) = tracing_appender::non_blocking(appender);
        std::io::Write::write_all(&mut writer, b"probe\n")?;
        drop(_guard);
        let found = std::fs::read_dir(&logs)?.filter_map(|e| e.ok()).any(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with("lockbayd.") && name.ends_with(".log")
        });
        assert!(found, "expected lockbayd.*.log in {}", logs.display());

        let target = root.join("target");
        std::fs::create_dir(&target)?;
        let link = root.join("link-logs");
        #[cfg(windows)]
        junction::create(&target, &link)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link)?;
        assert!(build_file_appender(&link, 7).is_err());

        let _ = std::fs::remove_dir_all(&root);
        Ok(())
    }
}
