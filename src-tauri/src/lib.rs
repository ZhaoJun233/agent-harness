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
    terminated: Mutex<bool>,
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

fn record_sidecar_issue(app_handle: &tauri::AppHandle, reason: String, is_terminated: bool) {
    if let Some(guard) = app_handle.try_state::<SidecarGuard>() {
        if let Ok(mut slot) = guard.failure_reason.lock() {
            if is_terminated || slot.is_none() {
                *slot = Some(reason.clone());
            }
        }
        if is_terminated {
            if let Ok(mut term) = guard.terminated.lock() {
                *term = true;
            }
        }
    }
    let event_name = if is_terminated {
        "harness://sidecar-failed"
    } else {
        "harness://sidecar-error"
    };
    let _ = app_handle.emit(event_name, reason);
}

fn spawn_backend_sidecar(
    app: &tauri::App, pid: u32,
) -> Result<CommandChild, Box<dyn std::error::Error>> {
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
                    record_sidecar_issue(
                        &app_handle,
                        format!("本地后端输出通道异常：{err}"),
                        false,
                    );
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("[sidecar terminated] {:?}", payload);
                    let msg = format!(
                        "本地后端引擎意外退出（code={:?}），可能已有另一个 Agent Harness 实例占用 18420 端口",
                        payload.code
                    );
                    record_sidecar_issue(&app_handle, msg, true);
                    break;
                }
                _ => {}
            }
        }
    });
    Ok(child)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_shell::init());
    let expected_parent_pid = if !tauri::is_dev() {
        let pid = std::process::id();
        builder = builder.plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("harness-init")
                .js_init_script(format!("window.__HARNESS_EXPECTED_PARENT_PID__ = {pid};"))
                .build(),
        );
        Some(pid)
    } else {
        None
    };

    builder
        .setup(move |app| {
            let (child, expected_pid, init_error, init_terminated) =
                if let Some(pid) = expected_parent_pid {
                    match spawn_backend_sidecar(app, pid) {
                        Ok(c) => (Some(c), Some(pid), None, false),
                        Err(err) => (
                            None,
                            Some(pid),
                            Some(format!("内置后端引擎无法启动：{err}")),
                            true,
                        ),
                    }
                } else {
                    (None, None, None, false)
                };
            app.manage(SidecarGuard {
                child: Mutex::new(child),
                expected_parent_pid: expected_pid,
                failure_reason: Mutex::new(init_error),
                terminated: Mutex::new(init_terminated),
            });
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished {
                return;
            }
            let app = webview.app_handle();
            let guard = app.state::<SidecarGuard>();
            if let Some(pid) = guard.expected_parent_pid {
                let _ = webview.eval(format!("window.__HARNESS_EXPECTED_PARENT_PID__ = {pid};"));
            }
            let reason_opt = guard.failure_reason.lock().ok().and_then(|s| s.clone());
            let is_terminated = guard.terminated.lock().map(|t| *t).unwrap_or(false);
            if let Some(reason) = reason_opt {
                let escaped = escape_js_string(&reason);
                let _ = webview.eval(format!(
                    "window.__HARNESS_SIDECAR_TERMINATED__ = {is_terminated}; window.__HARNESS_SIDECAR_ERROR__ = \"{escaped}\";"
                ));
                let ev = if is_terminated {
                    "harness://sidecar-failed"
                } else {
                    "harness://sidecar-error"
                };
                let _ = app.emit(ev, reason);
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
