mod daemon_bootstrap;

use daemon_bootstrap::{
    attach_sidecar_logs, build_auth_init_script, emit_issue, ensure_backend_running,
    escape_js_string, probe_daemon_listening, read_daemon_token, wait_for_daemon_token,
    BootstrapResult, DEFAULT_DAEMON_PORT,
};
use std::{sync::Mutex, time::Duration};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
use tauri_plugin_shell::process::CommandChild;

// 持有后端引导状态、确认令牌、预期父 PID 与失败信息，供页面加载时同步给前端。
#[allow(dead_code)]
struct SidecarGuard {
    child: Mutex<Option<CommandChild>>,
    confirmed_token: Mutex<Option<String>>,
    expected_parent_pid: Option<u32>,
    managed_by_shell: bool,
    failure_reason: Mutex<Option<String>>,
    terminated: Mutex<bool>,
}

fn record_sidecar_issue(app_handle: &AppHandle, reason: String, is_terminated: bool) {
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
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.eval(issue_script(&reason, true));
            }
        }
    }
    emit_issue(app_handle, reason, is_terminated);
}

fn issue_script(reason: &str, terminated: bool) -> String {
    let escaped = escape_js_string(reason);
    format!(
        "window.__HARNESS_SIDECAR_TERMINATED__ = {terminated}; window.__HARNESS_SIDECAR_ERROR__ = \"{escaped}\";"
    )
}

fn listening_token() -> Option<String> {
    probe_daemon_listening(DEFAULT_DAEMON_PORT)
        .then(read_daemon_token)
        .flatten()
}

fn publish_token(app: &AppHandle, token: String) {
    let guard = app.state::<SidecarGuard>();
    if let Ok(mut slot) = guard.confirmed_token.lock() {
        *slot = Some(token.clone());
    }
    if let Some(window) = app.get_webview_window("main") {
        let script = build_auth_init_script(Some(&token), guard.expected_parent_pid, true);
        if window.eval(script).is_err() {
            record_sidecar_issue(app, "无法向主窗口同步 lockbayd 控制面令牌".into(), true);
        }
    }
}

fn finish_bootstrap(app: &AppHandle, previous: Option<String>) {
    let guard = app.state::<SidecarGuard>();
    wait_for_daemon_token(
        previous.as_deref(),
        Duration::from_secs(5),
        listening_token,
        || guard.terminated.lock().map_or(true, |value| *value),
        |token| match token {
            Some(token) => publish_token(app, token),
            None => continue_bootstrap(app.clone(), previous.clone()),
        },
    );
}

fn continue_bootstrap(app: AppHandle, previous: Option<String>) {
    tauri::async_runtime::spawn_blocking(move || {
        let guard = app.state::<SidecarGuard>();
        wait_for_daemon_token(
            previous.as_deref(),
            Duration::from_secs(30),
            listening_token,
            || guard.terminated.lock().map_or(true, |value| *value),
            |token| match token {
                Some(token) => publish_token(&app, token),
                None => record_sidecar_issue(
                    &app,
                    "等待 lockbayd 监听端口并轮换控制面令牌超时，请检查日志后重启桌面端".into(),
                    true,
                ),
            },
        );
    });
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show_item = MenuItemBuilder::with_id("show", "显示主窗口").build(app)?;
    let quit_item = MenuItemBuilder::with_id("quit", "退出桌面端").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut tray_builder = TrayIconBuilder::with_id("lockbay-tray")
        .tooltip("Lockbay")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "show" => show_main_window(app_handle),
            "quit" => app_handle.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }
    let _ = tray_builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let dev_token = tauri::is_dev().then(listening_token).flatten();
    let initial_script = build_auth_init_script(dev_token.as_deref(), None, !tauri::is_dev());

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("lockbay-init")
                .js_init_script(initial_script)
                .build(),
        );

    builder
        .setup(move |app| {
            let boot = if tauri::is_dev() {
                Ok(BootstrapResult {
                    token: listening_token(),
                    ..Default::default()
                })
            } else {
                ensure_backend_running(app)
            };
            let (boot, error) = match boot {
                Ok(boot) => (boot, None),
                Err(error) => (BootstrapResult::default(), Some(error)),
            };
            app.manage(SidecarGuard {
                child: Mutex::new(boot.child),
                confirmed_token: Mutex::new(boot.token),
                expected_parent_pid: boot.expected_parent_pid,
                managed_by_shell: boot.managed_by_shell || error.is_some(),
                terminated: Mutex::new(error.is_some()),
                failure_reason: Mutex::new(error),
            });
            if let Some((rx, previous)) = boot.pending {
                attach_sidecar_logs(app.handle().clone(), rx, record_sidecar_issue);
                finish_bootstrap(app.handle(), previous);
            }
            // 托盘初始化失败时不阻断主窗口启动（兼容无托盘环境的 CI/Linux 会话）。
            let _ = setup_tray(app);
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished {
                return;
            }
            let app = webview.app_handle();
            let guard = app.state::<SidecarGuard>();
            let mut token = guard.confirmed_token.lock().ok().and_then(|s| s.clone());
            if token.is_none() && !guard.managed_by_shell {
                token = listening_token();
            }
            if token.is_some() || !guard.managed_by_shell {
                let _ = webview.eval(build_auth_init_script(
                    token.as_deref(),
                    guard.expected_parent_pid,
                    guard.managed_by_shell,
                ));
            }

            let reason_opt = guard.failure_reason.lock().ok().and_then(|s| s.clone());
            let is_terminated = guard.terminated.lock().map(|t| *t).unwrap_or(false);
            if let Some(reason) = reason_opt {
                let _ = webview.eval(issue_script(&reason, is_terminated));
                emit_issue(app, reason, is_terminated);
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
