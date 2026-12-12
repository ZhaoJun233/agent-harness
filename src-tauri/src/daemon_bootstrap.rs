use std::{
    env,
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};
use tauri::{async_runtime::Receiver, App, AppHandle, Emitter};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

pub const DEFAULT_DAEMON_PORT: u16 = 18420;

/// 桌面薄壳后端引导状态（零业务逻辑，仅负责探活、拉起与读取内存凭证）。
#[derive(Default)]
pub struct BootstrapResult {
    pub child: Option<CommandChild>,
    pub expected_parent_pid: Option<u32>,
    pub managed_by_shell: bool,
    pub token: Option<String>,
    pub pending: Option<(Receiver<CommandEvent>, Option<String>)>,
}

pub fn escape_js_string(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c if c < '\x20' || c == '\u{2028}' || c == '\u{2029}' => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            _ => out.push(ch),
        }
    }
    out
}

/// 探测本地回环端口是否已有常驻守护进程监听。
pub fn probe_daemon_listening(port: u16) -> bool {
    let addr = ([127, 0, 0, 1], port).into();
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok()
}

fn resolve_token_path() -> Option<PathBuf> {
    let custom_dir = env::var_os("LOCKBAY_DATA_DIR")
        .filter(|v| !v.is_empty())
        .or_else(|| env::var_os("HARNESS_DATA_DIR").filter(|v| !v.is_empty()))
        .map(PathBuf::from);
    let data_dir = match custom_dir {
        Some(dir) => dir,
        None => env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)?
            .join(".lockbay"),
    };
    Some(data_dir.join("daemon.token"))
}

/// 校验令牌文本仅包含合法的非空 ASCII 十六进制字符，防止异常文件内容注入脚本。
pub fn parse_daemon_token(raw: &str) -> Option<String> {
    let token = raw.trim();
    (!token.is_empty() && token.chars().all(|ch| ch.is_ascii_hexdigit())).then(|| token.to_owned())
}

/// 从 ~/.lockbay/daemon.token（或覆盖目录）读取控制面 Bearer Token，仅用于内存注入。
pub fn read_daemon_token() -> Option<String> {
    let path = resolve_token_path()?;
    let raw = std::fs::read_to_string(path).ok()?;
    parse_daemon_token(&raw)
}

/// 构造仅驻留内存的 WebView 初始化脚本，严禁写入 localStorage 或 sessionStorage。
pub fn build_auth_init_script(
    token: Option<&str>,
    expected_parent_pid: Option<u32>,
    managed_by_shell: bool,
) -> String {
    let mut script = String::new();
    if let Some(pid) = expected_parent_pid {
        script.push_str(&format!("window.__HARNESS_EXPECTED_PARENT_PID__ = {pid};"));
    }
    match token {
        Some(secret) => {
            let escaped = escape_js_string(secret);
            script.push_str(&format!(
                "window.__LOCKBAY_AUTH__ = Object.freeze({{ token: \"{escaped}\", managedByShell: {managed_by_shell} }});window.dispatchEvent(new Event('lockbay-auth-ready'));"
            ));
        }
        None => {
            script.push_str(&format!(
                "window.__LOCKBAY_AUTH__ = Object.freeze({{ managedByShell: {managed_by_shell} }});"
            ));
        }
    }
    script
}

/// 等待新拉起的 lockbayd 端口监听就绪，且 daemon.token 已轮换为区别于旧值的新令牌。
pub fn wait_for_daemon_token(
    previous: Option<&str>,
    timeout: Duration,
    mut probe: impl FnMut() -> Option<String>,
    terminated: impl Fn() -> bool,
    complete: impl FnOnce(Option<String>),
) {
    let deadline = Instant::now() + timeout;
    while !terminated() {
        if Instant::now() >= deadline {
            return complete(None);
        }
        let fresh = probe().filter(|token| Some(token.as_str()) != previous);
        if terminated() {
            return;
        }
        if fresh.is_some() && Instant::now() < deadline {
            return complete(fresh);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(Duration::from_millis(50).min(remaining));
    }
}

pub fn attach_sidecar_logs(
    app_handle: AppHandle,
    mut rx: Receiver<CommandEvent>,
    on_issue: fn(&AppHandle, String, bool),
) {
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stderr(line) => {
                    eprintln!("[sidecar stderr] {}", String::from_utf8_lossy(&line));
                }
                CommandEvent::Error(err) => {
                    eprintln!("[sidecar error] {err}");
                    on_issue(&app_handle, format!("本地后端输出通道异常：{err}"), false);
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("[sidecar terminated] {:?}", payload);
                    let msg = format!(
                        "本地后端引擎意外退出（code={:?}），可能已有另一个 Lockbay 实例占用 18420 端口",
                        payload.code
                    );
                    on_issue(&app_handle, msg, true);
                    break;
                }
                _ => {}
            }
        }
    });
}

/// 生产态优先复用已运行的常驻 lockbayd；若未运行则拉起随应用打包的原生 lockbayd。
pub fn ensure_backend_running(app: &App) -> Result<BootstrapResult, String> {
    if probe_daemon_listening(DEFAULT_DAEMON_PORT) {
        return Ok(BootstrapResult {
            token: read_daemon_token(),
            ..Default::default()
        });
    }
    let previous_token = read_daemon_token();
    let (rx, child) = app
        .shell()
        .sidecar("lockbayd")
        .map_err(|err| format!("内置 lockbayd 守护进程无法定位：{err}"))?
        .args(["--host", "127.0.0.1", "--port", "18420"])
        .spawn()
        .map_err(|err| format!("内置 lockbayd 守护进程无法启动：{err}"))?;
    Ok(BootstrapResult {
        child: Some(child),
        managed_by_shell: true,
        pending: Some((rx, previous_token)),
        ..Default::default()
    })
}

pub fn emit_issue(app_handle: &AppHandle, reason: String, is_terminated: bool) {
    let event_name = if is_terminated {
        "harness://sidecar-failed"
    } else {
        "harness://sidecar-error"
    };
    let _ = app_handle.emit(event_name, reason);
}

#[cfg(test)]
mod tests {
    use super::{escape_js_string, parse_daemon_token, wait_for_daemon_token, Duration};

    #[test]
    fn delivers_only_the_delayed_rotated_token() {
        let mut probes = [None, Some("dead"), Some("beef")].into_iter();
        let mut result = None;
        wait_for_daemon_token(
            Some("dead"),
            Duration::from_secs(2),
            || probes.next().flatten().map(str::to_owned),
            || false,
            |token| result = token,
        );
        assert_eq!(result.as_deref(), Some("beef"));
    }

    #[test]
    fn reports_timeout_when_token_never_rotates() {
        let mut result = None;
        wait_for_daemon_token(
            Some("dead"),
            Duration::from_millis(60),
            || Some("dead".into()),
            || false,
            |token| result = Some(token),
        );
        assert_eq!(result, Some(None));
    }

    #[test]
    fn stops_without_overwriting_an_early_exit() {
        let probe = || panic!("probed after exit");
        let complete = |_| panic!("completed after exit");
        wait_for_daemon_token(None, Duration::from_secs(1), probe, || true, complete);
    }

    #[test]
    fn escapes_control_and_line_separator_chars() {
        let escaped = escape_js_string("a\\b\"c\n\r\x00\x1f\u{2028}\u{2029}");
        let expected = concat!(r#"a\\b\"c\n\r\u0000\u001f"#, "\\", "u2028", "\\", "u2029");
        assert_eq!(escaped, expected);
    }

    #[test]
    fn validates_ascii_hex_daemon_tokens() {
        assert_eq!(
            parse_daemon_token("  deadBEEF0123  ").as_deref(),
            Some("deadBEEF0123")
        );
        assert!(parse_daemon_token("").is_none());
        assert!(parse_daemon_token("   ").is_none());
        assert!(parse_daemon_token("abc\"+alert(1)").is_none());
        assert!(parse_daemon_token("012345g").is_none());
    }
}
