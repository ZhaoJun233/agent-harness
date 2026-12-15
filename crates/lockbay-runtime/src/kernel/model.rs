use crate::{
    artifacts::{ArtifactError as E, Result},
    discovery::{cli_presets, find_executable},
    worktrees::Worktree,
};
use lockbay_core::{IsolationMode, ProcessId};
use std::path::{Path, PathBuf};

const ALLOWED_EFFORTS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];

pub fn default_preset_model(preset_id: &str) -> (Option<String>, Option<String>) {
    match preset_id {
        "claude" => (Some("Claude Opus 4.6".into()), Some("high".into())),
        "codex" => (Some("GPT-5.3-Codex".into()), Some("xhigh".into())),
        "gemini" => (Some("Gemini 2.5 Pro".into()), Some("medium".into())),
        _ => (None, None),
    }
}

/// 解析生效模型名：显式参数 > `custom_cmd` 内 `--model`/`-m` > 预设默认模型名。
pub fn resolve_model_name(
    preset_id: &str,
    explicit: Option<&str>,
    custom_cmd: Option<&str>,
) -> Option<String> {
    if let Some(name) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(name.chars().take(128).collect());
    }
    if let Some(raw) = custom_cmd
        && let Ok(words) = split_command(raw)
        && let Some(found) = extract_flag(&words, &["--model", "-m"])
    {
        return Some(found);
    }
    default_preset_model(preset_id).0
}

/// 解析并校验推理强度档位（如 `low / medium / high / xhigh`），显式非法值硬拒绝。
pub fn resolve_reasoning_effort(preset_id: &str, explicit: Option<&str>) -> Result<Option<String>> {
    match explicit {
        None => Ok(default_preset_model(preset_id).1),
        Some(raw) => {
            let norm = raw.trim().to_ascii_lowercase();
            if norm.is_empty() || !ALLOWED_EFFORTS.contains(&norm.as_str()) {
                return Err(E::Invalid(format!(
                    "Unsupported reasoning_effort '{raw}'; expected one of minimal/low/medium/high/xhigh/max"
                )));
            }
            Ok(Some(norm))
        }
    }
}

fn extract_flag(words: &[String], flags: &[&str]) -> Option<String> {
    let mut it = words.iter();
    while let Some(tok) = it.next() {
        for flag in flags {
            if tok == flag {
                return it
                    .next()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
            }
            if let Some(val) = tok.strip_prefix(&format!("{flag}=")) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
        }
    }
    None
}

pub(crate) fn split_command(raw: &str) -> Result<Vec<String>> {
    #[cfg(unix)]
    {
        shell_words::split(raw).map_err(|e| E::Invalid(format!("Invalid custom_cmd quoting: {e}")))
    }
    #[cfg(windows)]
    {
        let mut out = Vec::new();
        let mut word = String::new();
        let (mut quote, mut started) = (false, false);
        let mut chars = raw.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '\\' if chars.peek() == Some(&'"') => {
                    chars.next();
                    word.push('"');
                    started = true;
                }
                '"' => {
                    quote = !quote;
                    started = true;
                }
                c if !quote && c.is_whitespace() => {
                    if started {
                        out.push(std::mem::take(&mut word));
                        started = false;
                    }
                }
                c => {
                    word.push(c);
                    started = true;
                }
            }
        }
        if quote {
            return Err(E::Invalid(
                "Invalid custom_cmd quoting: No closing quotation".into(),
            ));
        }
        if started {
            out.push(word);
        }
        Ok(out)
    }
}

pub(super) fn resolve_launch_command(
    repo_root: &Path,
    preset_id: &str,
    model_name: Option<&str>,
    custom_cmd: Option<&str>,
) -> Result<(PathBuf, Vec<String>)> {
    if let Some(raw) = custom_cmd.filter(|s| !s.trim().is_empty()) {
        let words = split_command(raw)?;
        let (first, rest) = words
            .split_first()
            .ok_or_else(|| E::Invalid("custom_cmd is empty".into()))?;
        let candidate = Path::new(first);
        let exe = if candidate.is_absolute() || candidate.components().count() > 1 {
            Some(repo_root.join(candidate)).filter(|p| p.is_file())
        } else {
            find_executable(first)
        }
        .ok_or_else(|| E::Invalid(format!("Executable not found: {first}")))?;
        return Ok((exe, rest.to_vec()));
    }
    let preset = cli_presets()
        .into_iter()
        .find(|p| p.preset_id == preset_id)
        .and_then(|p| p.resolved_path)
        .ok_or_else(|| E::Invalid(format!("CLI preset '{preset_id}' is not installed")))?;
    let mut args: Vec<String> = match preset_id {
        "claude" => vec![
            "--output-format".into(),
            "stream-json".into(),
            "--verbose".into(),
        ],
        "codex" => vec!["exec".into(), "--json".into()],
        "gemini" => vec!["--output-format".into(), "stream-json".into()],
        _ => Vec::new(),
    };
    if let Some(model) = model_name
        && matches!(preset_id, "claude" | "codex" | "gemini")
    {
        args.push("--model".into());
        args.push(model.to_owned());
    }
    Ok((PathBuf::from(preset), args))
}

pub(super) fn build_root_env(
    token: &lockbay_core::RedactedSecret<String>,
    api_port: u16,
    cfg: &super::root_guard::RootConfig,
    proc_id: &lockbay_core::ProcessId,
) -> std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString> {
    let mut env = super::token::child_process_env(token);
    for (k, v) in [
        ("LOCKBAY_API_URL", format!("http://127.0.0.1:{api_port}")),
        ("LOCKBAY_CLIENT_HEADER", "agent-kernel".into()),
        ("LOCKBAY_WORKSPACE_ID", cfg.workspace_id.clone()),
        ("LOCKBAY_GOAL_ID", cfg.goal_id.to_string()),
        ("LOCKBAY_PROCESS_ID", proc_id.to_string()),
        (
            "LOCKBAY_SKILLS_INDEX",
            cfg.skills_index_path.display().to_string(),
        ),
    ] {
        env.insert(k.into(), v.into());
    }
    if let Some(m) = &cfg.model_name {
        env.insert("LOCKBAY_MODEL_NAME".into(), m.into());
    }
    if let Some(e) = &cfg.reasoning_effort {
        env.insert("LOCKBAY_REASONING_EFFORT".into(), e.into());
    }
    env
}

/// 为 Root 准备执行目录：Worktree 模式强制要求有效 Git 仓库且创建失败直接报错，绝不静默回退主仓。
pub(super) fn prepare_cwd(
    cfg: &super::root_guard::RootConfig,
    proc_id: &ProcessId,
) -> Result<(PathBuf, Option<String>, Option<Worktree>)> {
    if cfg.isolation_mode == IsolationMode::Worktree {
        if !cfg.repo_root.join(".git").exists() {
            return Err(E::Invalid(
                "worktree isolation requires a Git repository".into(),
            ));
        }
        let wt = Worktree::locate(&cfg.repo_root, proc_id.as_safe_id())?;
        wt.create(None)?;
        let path = wt.planned_path().to_path_buf();
        return Ok((path.clone(), Some(path.display().to_string()), Some(wt)));
    }
    Ok((cfg.repo_root.clone(), None, None))
}
