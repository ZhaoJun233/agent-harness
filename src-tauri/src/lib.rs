use std::sync::Mutex;
use tauri::{Emitter, Manager};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

// 持有 CommandChild 与预期父 PID，退出/异常时向前端上报失败状态
#[allow(dead_code)]
struct SidecarGuard {
    child: Mutex<Option<CommandChild>>,
    expected_parent_pid: Option<u32>,
    failure_reason: Mutex<Option<String>>,
}

fn escape_js_string(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            _ => out.push(ch),
        }
    }
    out
}

fn record_sidecar_failure(app_handle: &tauri::AppHandle, reason: String) {
    if let Some(guard) = app_handle.try_state::<SidecarGuard>() {
        if let Ok(mut slot) = guard.failure_reason.lock() {
            *slot = Some(reason.clone());
        }
    }
    let _ = app_handle.emit("harness://sidecar-failed", reason);
}

fn spawn_backend_sidecar(app: &tauri::App) -> Result<(CommandChild, u32), Box<dyn std::error::Error>> {
    let pid = std::process::id();
    let parent_pid = pid.to_string();
    let (mut rx, child) = app
        .shell()
        .sidecar("agent-harness-backend")?
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            "18420",
            "--parent-pid",
            &parent_pid,
        ])
        .spawn()?;
    let app_handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stderr(line) => {
                    eprintln!("[sidecar stderr] {}", String::from_utf8_lossy(&line));
                }
                CommandEvent::Error(err) => {
                    eprintln!("[sidecar error] {err}");
                    record_sidecar_failure(&app_handle, format!("本地后端进程启动错误：{err}"));
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("[sidecar terminated] {:?}", payload);
                    let msg = format!(
                        "本地后端引擎意外退出（code={:?}），可能已有另一个 Agent Harness 实例占用 18420 端口",
                        payload.code
                    );
                    record_sidecar_failure(&app_handle, msg);
                    break;
                }
                _ => {}
            }
        }
    });
    Ok((child, pid))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let (child, expected_pid) = if !tauri::is_dev() {
                let (c, pid) = spawn_backend_sidecar(app)?;
                (Some(c), Some(pid))
            } else {
                (None, None)
            };
            app.manage(SidecarGuard {
                child: Mutex::new(child),
                expected_parent_pid: expected_pid,
                failure_reason: Mutex::new(None),
            });
            Ok(())
        })
        .on_page_load(|webview, _| {
            let app = webview.app_handle();
            let guard = app.state::<SidecarGuard>();
            if let Some(pid) = guard.expected_parent_pid {
                let _ = webview.eval(format!("window.__HARNESS_EXPECTED_PARENT_PID__ = {pid};"));
            }
            if let Ok(slot) = guard.failure_reason.lock() {
                if let Some(ref reason) = *slot {
                    let escaped = escape_js_string(reason);
                    let _ =
                        webview.eval(format!("window.__HARNESS_SIDECAR_ERROR__ = \"{escaped}\";"));
                }
            };
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
