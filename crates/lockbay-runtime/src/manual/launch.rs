use super::{Preset, Start};
use crate::{
    artifacts::{ArtifactError as E, Result},
    discovery::cli_presets,
    pty::Launch,
};
use std::{
    collections::BTreeMap,
    env,
    ffi::OsString,
    path::{Path, PathBuf},
};

pub(super) struct Env {
    pub agent: String,
    pub ws: String,
    pub port: u16,
    pub task: Option<(String, PathBuf)>,
}
fn environment(ctx: &Env) -> BTreeMap<OsString, OsString> {
    let mut env: BTreeMap<_, _> = env::vars_os()
        .filter(|(k, _)| {
            !matches!(
                k.to_string_lossy().to_ascii_uppercase().as_str(),
                "CLAUDECODE"
                    | "HARNESS_API_URL"
                    | "HARNESS_CLIENT_HEADER"
                    | "HARNESS_AGENT_ID"
                    | "HARNESS_WORKSPACE_ID"
                    | "HARNESS_TASK_ID"
                    | "HARNESS_PROMPT_FILE"
                    | "LOCKBAY_API_URL"
                    | "LOCKBAY_CLIENT_HEADER"
                    | "LOCKBAY_AGENT_ID"
                    | "LOCKBAY_WORKSPACE_ID"
                    | "LOCKBAY_TASK_ID"
                    | "LOCKBAY_PROMPT_FILE"
            )
        })
        .collect();
    let api_url = format!("http://127.0.0.1:{}", ctx.port);
    // 过渡期同时注入 LOCKBAY_* 与兼容 HARNESS_* 环境变量，确保新旧 Hook 脚本均可用。
    for (k, v) in [
        ("LOCKBAY_API_URL", api_url.clone()),
        ("LOCKBAY_CLIENT_HEADER", "cli-hook".into()),
        ("LOCKBAY_AGENT_ID", ctx.agent.clone()),
        ("LOCKBAY_WORKSPACE_ID", ctx.ws.clone()),
        ("HARNESS_API_URL", api_url),
        ("HARNESS_CLIENT_HEADER", "cli-hook".into()),
        ("HARNESS_AGENT_ID", ctx.agent.clone()),
        ("HARNESS_WORKSPACE_ID", ctx.ws.clone()),
    ] {
        env.insert(k.into(), v.into());
    }
    if let Some((id, prompt)) = &ctx.task {
        env.insert("LOCKBAY_TASK_ID".into(), id.into());
        env.insert("LOCKBAY_PROMPT_FILE".into(), prompt.as_os_str().into());
        env.insert("HARNESS_TASK_ID".into(), id.into());
        env.insert("HARNESS_PROMPT_FILE".into(), prompt.as_os_str().into());
    }
    env
}

fn command(raw: &str) -> Result<Vec<String>> {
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
                    started = true
                }
                '"' => {
                    quote = !quote;
                    started = true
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
            out.push(word)
        }
        Ok(out)
    }
}

pub(super) fn make(req: &Start, cwd: &Path, ctx: &Env) -> Result<Launch> {
    let (exe, args) = if req.preset_id == Preset::Custom {
        let words = command(req.custom_cmd.as_deref().unwrap_or(""))?;
        let (cmd, args) = words
            .split_first()
            .ok_or_else(|| E::Invalid("custom_cmd is required".into()))?;
        (
            resolve(cmd, cwd)?,
            args.iter().map(OsString::from).collect(),
        )
    } else {
        let id = req.preset_id.name();
        let p = cli_presets()
            .into_iter()
            .find(|p| p.preset_id == id)
            .and_then(|p| p.resolved_path)
            .ok_or_else(|| E::Invalid(format!("CLI preset '{id}' is not installed")))?;
        let args = ctx
            .task
            .as_ref()
            .map(|(_, prompt)| {
                vec![
                    if req.preset_id == Preset::Codex {
                        "exec"
                    } else {
                        "-p"
                    }
                    .into(),
                    format!(
                        "Read and complete the task in {}",
                        prompt.to_string_lossy().replace('\\', "/")
                    )
                    .into(),
                ]
            })
            .unwrap_or_default();
        (p.into(), args)
    };
    let spec = Launch {
        exe,
        args,
        cwd: cwd.into(),
        env: environment(ctx),
        #[cfg(windows)]
        shell_line: None,
    };
    #[cfg(windows)]
    let spec = batch_wrapper(spec)?;
    Ok(spec)
}

#[cfg(windows)]
fn batch_wrapper(mut spec: Launch) -> Result<Launch> {
    if spec
        .exe
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("cmd") || s.eq_ignore_ascii_case("bat"))
    {
        let mut values = vec![spec.exe.as_os_str().to_owned()];
        values.append(&mut spec.args);
        let mut line = Vec::new();
        for s in values {
            let s = s.to_string_lossy();
            if s.contains(['\r', '\n', '"', '%', '!', '^', '&', '|', '<', '>', '(', ')']) {
                return Err(E::Invalid("Unsafe batch wrapper argument".into()));
            }
            line.push(format!("\"{s}\""));
        }
        spec.exe = cmd_exe()?;
        spec.shell_line = Some(line.join(" "));
    }
    Ok(spec)
}

fn resolve(cmd: &str, cwd: &Path) -> Result<PathBuf> {
    let path = Path::new(cmd);
    let found = if path.is_absolute() || path.components().count() > 1 {
        Some(cwd.join(path)).filter(|p| p.is_file())
    } else {
        crate::discovery::find_executable(cmd)
    };
    found.ok_or_else(|| E::Invalid(format!("Executable not found: {cmd}")))
}

#[cfg(windows)]
fn cmd_exe() -> Result<PathBuf> {
    env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map(|p| p.join("System32/cmd.exe"))
        .filter(|p| p.is_file())
        .ok_or_else(|| E::Invalid("System command processor unavailable".into()))
}

pub(super) fn verify(line: &str, cwd: &Path, ctx: &Env) -> Result<Launch> {
    #[cfg(windows)]
    let (exe, args) = (cmd_exe()?, Vec::new());
    #[cfg(unix)]
    let (exe, args) = (PathBuf::from("/bin/sh"), vec!["-c".into(), line.into()]);
    Ok(Launch {
        exe,
        args,
        cwd: cwd.into(),
        env: environment(ctx),
        #[cfg(windows)]
        shell_line: Some(line.into()),
    })
}
