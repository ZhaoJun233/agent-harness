mod daemon_bootstrap;
use daemon_bootstrap::{
    build_auth_init_script, escape_js_string, external_ready, managed_probe,
    probe_daemon_listening, read_daemon_token, request_managed_shutdown, resolve_data_dir,
    wait_for_probe, OwnershipProof, DEFAULT_DAEMON_PORT,
};
#[rustfmt::skip]
use std::{sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard}, time::Duration};
#[rustfmt::skip]
use tauri::{async_runtime::Receiver, menu::{MenuBuilder, MenuItemBuilder}, tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent}, AppHandle, Emitter, Listener, Manager, RunEvent};
#[rustfmt::skip]
use tauri_plugin_shell::{process::{CommandChild, CommandEvent}, ShellExt};
const BOOT_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
const QUIT_EVENT: &str = "lockbay://request-close";
#[rustfmt::skip]
#[derive(Default)]
struct ShellState {
    child: Option<CommandChild>, token: Option<String>, proof: Option<OwnershipProof>,
    parent_pid: Option<u32>, managed: bool, failure: Option<String>, terminated: bool,
    generation: u64, bootstrapping: bool, exited: Arc<(Mutex<bool>, Condvar)>,
}
/// 生产态初始即视为受管壳托管，未拿到已验证令牌前绝不覆盖 managedByShell。
#[rustfmt::skip]
static SHELL: LazyLock<Mutex<ShellState>> = LazyLock::new(|| Mutex::new(ShellState { managed: !tauri::is_dev(), bootstrapping: !tauri::is_dev(), ..Default::default() }));
#[rustfmt::skip]
fn lock_state() -> MutexGuard<'static, ShellState> { SHELL.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) }
#[rustfmt::skip]
fn current_pid() -> u32 { std::process::id() }
/// 仅允许本壳主窗口合法来源；拒绝外部跳转页。
#[rustfmt::skip]
pub(crate) fn is_allowed_page_url(url: &str, dev: bool) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else { return false; };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') { return false; }
    let (host, port) = match authority.rsplit_once(':') { Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => (h, Some(p)), Some(_) => return false, None => (authority, None) };
    let (scheme, host) = (scheme.to_ascii_lowercase(), host.to_ascii_lowercase());
    if dev { matches!(scheme.as_str(), "http" | "https") && matches!(host.as_str(), "localhost" | "127.0.0.1") }
    else { port.is_none() && matches!((scheme.as_str(), host.as_str()), ("tauri", "localhost") | ("http", "tauri.localhost") | ("https", "tauri.localhost")) }
}
/// 清空页面内存中的旧令牌与父 PID 期望值。
#[rustfmt::skip]
fn clear_credentials_script(managed: bool) -> String { format!("delete window.__LOCKBAY_EXPECTED_PARENT_PID__; window.__LOCKBAY_AUTH__ = Object.freeze({{ managedByShell: {managed} }});") }
#[rustfmt::skip]
fn issue_script(reason: &str, terminated: bool, managed: bool) -> String {
    let cleared = if terminated { clear_credentials_script(managed) } else { String::new() };
    format!("{cleared}window.__LOCKBAY_DAEMON_TERMINATED__ = {terminated}; window.__LOCKBAY_DAEMON_ERROR__ = \"{}\";", escape_js_string(reason))
}
#[rustfmt::skip]
fn record_issue(app: &AppHandle, reason: String, terminated: bool) {
    let managed = {
        let mut state = lock_state();
        if terminated { state.token = None; state.proof = None; state.terminated = true; state.bootstrapping = false; state.failure = Some(reason.clone()); }
        else if state.failure.is_none() { state.failure = Some(reason.clone()); }
        state.managed
    };
    if terminated { if let Some(window) = app.get_webview_window("main") { if window.url().is_ok_and(|url| is_allowed_page_url(url.as_str(), tauri::is_dev())) { let _ = window.eval(issue_script(&reason, true, managed)); } } }
    emit_issue(app, reason, terminated);
}
#[rustfmt::skip]
fn publish_token(app: &AppHandle, token: String, proof: Option<OwnershipProof>, managed: bool, parent: Option<u32>, generation: Option<u64>) -> bool {
    let Some(window) = app.get_webview_window("main") else { return false; };
    if !window.url().is_ok_and(|url| is_allowed_page_url(url.as_str(), tauri::is_dev())) { record_issue(app, "主窗口页面来源不受信任，已拒绝注入控制面令牌".into(), true); return false; }
    {
        let mut state = lock_state();
        if state.terminated || generation.is_some_and(|gen| state.generation != gen) { return false; }
        state.token = Some(token.clone()); state.proof = proof; state.managed = managed; state.parent_pid = parent; state.bootstrapping = false;
    }
    if window.eval(build_auth_init_script(Some(&token), parent, managed)).is_err() { record_issue(app, "无法向主窗口同步 lockbayd 控制面令牌".into(), true); return false; }
    true
}
#[rustfmt::skip]
fn run_bootstrap(app: AppHandle) {
    { let mut state = lock_state(); state.token = None; state.proof = None; state.bootstrapping = true; }
    if tauri::is_dev() {
        if let Some(token) = read_daemon_token().filter(|_| probe_daemon_listening(DEFAULT_DAEMON_PORT)) { publish_token(&app, token, None, false, None, None); } else { lock_state().bootstrapping = false; }
        return;
    }
    let Some(dir) = resolve_data_dir() else { record_issue(&app, "无法定位 Lockbay 私有数据目录".into(), true); return; };
    if probe_daemon_listening(DEFAULT_DAEMON_PORT) {
        match external_ready(&dir, DEFAULT_DAEMON_PORT) {
            Ok((token, _)) => { publish_token(&app, token, None, false, None, None); }
            Err(reason) => record_issue(&app, format!("无法复用本地端口 {DEFAULT_DAEMON_PORT}：{reason}"), true),
        }
        return;
    }
    let parent = current_pid();
    let (child, rx, previous) = match spawn_managed(&app, parent) { Ok(value) => value, Err(err) => { record_issue(&app, err, true); return; } };
    let child_pid = child.pid();
    let exited = Arc::new((Mutex::new(false), Condvar::new()));
    { let mut state = lock_state(); state.child = Some(child); state.managed = true; state.parent_pid = Some(parent); state.exited = Arc::clone(&exited); }
    attach_sidecar_logs(app.clone(), rx, exited, record_issue);
    let mut result = None;
    let prev = previous.as_deref();
    wait_for_probe(prev, BOOT_TIMEOUT, || managed_probe(&dir, DEFAULT_DAEMON_PORT, parent, child_pid, prev), || lock_state().terminated, |outcome| result = Some(outcome));
    if lock_state().terminated {
        let mut state = lock_state();
        state.child = None; state.managed = false; state.parent_pid = None; state.bootstrapping = false;
        return;
    }
    match result.unwrap_or_else(|| Err("等待本地后端引导结束失败".into())) {
        Ok((token, proof)) => { publish_token(&app, token, proof, true, Some(parent), None); }
        Err(reason) => {
            let child = lock_state().child.take();
            if let Some(child) = child { let _ = child.kill(); }
            { let mut state = lock_state(); state.managed = false; state.parent_pid = None; }
            record_issue(&app, reason, true);
        }
    }
}
/// 页面重载后按最新一代重新完成归属校验，再发布新令牌。
#[rustfmt::skip]
fn revalidate_ownership(app: AppHandle, generation: u64) {
    let Some(dir) = resolve_data_dir() else { if latest(generation) { record_issue(&app, "无法定位 Lockbay 私有数据目录".into(), true); } return; };
    let (managed, parent, child_pid) = { let state = lock_state(); (state.managed, state.parent_pid, state.child.as_ref().map(CommandChild::pid)) };
    let outcome: Option<Result<(String, Option<OwnershipProof>), String>> = if managed && child_pid.is_some() {
        let (parent, child) = (parent.unwrap_or_else(current_pid), child_pid.unwrap_or_default());
        let mut result = None;
        wait_for_probe(None, BOOT_TIMEOUT, || managed_probe(&dir, DEFAULT_DAEMON_PORT, parent, child, None), || { let state = lock_state(); state.generation != generation || state.terminated }, |outcome| result = Some(outcome));
        result
    } else if probe_daemon_listening(DEFAULT_DAEMON_PORT) {
        Some(external_ready(&dir, DEFAULT_DAEMON_PORT).map(|(token, _)| (token, None)))
    } else {
        Some(Err("本地后端端口未监听，无法重新验证归属".into()))
    };
    if !latest(generation) { return; }
    match outcome { Some(Ok((token, proof))) => { publish_token(&app, token, proof, managed, parent, Some(generation)); }, Some(Err(reason)) => record_issue(&app, reason, true), None => {} }
}
#[rustfmt::skip]
fn latest(generation: u64) -> bool { let state = lock_state(); state.generation == generation && !state.terminated }
/// 前端断线后请求重验：校验主窗口来源，同步清空旧凭据并递增代次，再按最新一代后台复验归属。
#[rustfmt::skip]
fn request_reverify(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return; };
    if !window.url().is_ok_and(|url| is_allowed_page_url(url.as_str(), tauri::is_dev())) { return; }
    let (generation, managed, terminated, bootstrapping) = { let mut state = lock_state(); state.token = None; state.proof = None; state.generation = state.generation.wrapping_add(1); (state.generation, state.managed, state.terminated, state.bootstrapping) };
    let _ = window.eval(clear_credentials_script(managed));
    if terminated || bootstrapping { return; }
    let app = app.clone(); tauri::async_runtime::spawn_blocking(move || revalidate_ownership(app, generation));
}
#[rustfmt::skip]
fn spawn_managed(app: &AppHandle, parent_pid: u32) -> Result<(CommandChild, Receiver<CommandEvent>, Option<String>), String> {
    let previous = read_daemon_token();
    let (port, parent) = (DEFAULT_DAEMON_PORT.to_string(), parent_pid.to_string());
    let (rx, child) = app.shell().sidecar("lockbayd").map_err(|err| format!("内置 lockbayd 守护进程无法定位：{err}"))?
        .args(["--host", "127.0.0.1", "--port", port.as_str(), "--ephemeral-parent-pid", parent.as_str()]).spawn().map_err(|err| format!("内置 lockbayd 守护进程无法启动：{err}"))?;
    Ok((child, rx, previous))
}
#[rustfmt::skip]
fn attach_sidecar_logs(app_handle: AppHandle, mut rx: Receiver<CommandEvent>, exited: Arc<(Mutex<bool>, Condvar)>, on_issue: fn(&AppHandle, String, bool)) {
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stderr(line) => eprintln!("[sidecar stderr] {}", String::from_utf8_lossy(&line)),
                CommandEvent::Error(err) => { eprintln!("[sidecar error] {err}"); on_issue(&app_handle, format!("本地后端输出通道异常：{err}"), false); }
                CommandEvent::Terminated(payload) => {
                    eprintln!("[sidecar terminated] {:?}", payload); { let (lock, cv) = &*exited; *lock.lock().unwrap_or_else(|p| p.into_inner()) = true; cv.notify_all(); }
                    on_issue(&app_handle, format!("本地后端引擎意外退出（code={:?}），可能已有另一个 Lockbay 实例占用 18420 端口", payload.code), true);
                    break;
                }
                _ => {}
            }
        }
    });
}
#[rustfmt::skip]
fn emit_issue(app_handle: &AppHandle, reason: String, is_terminated: bool) {
    let event = if is_terminated { "lockbay://daemon-failed" } else { "lockbay://daemon-error" };
    let _ = app_handle.emit(event, reason);
}
/// 仅对本壳受管 child 发送归属匹配的停机请求，并按所持 child 的退出事件确认（上限 5s）。
#[rustfmt::skip]
fn shutdown_on_exit() {
    let (managed, child, proof, parent, exited) = {
        let mut state = lock_state(); let parent = state.parent_pid.unwrap_or_else(current_pid);
        let exited = Arc::clone(&state.exited); let (child, proof) = (state.child.take(), state.proof.take()); state.token = None;
        (state.managed, child, proof, parent, exited)
    };
    if !managed { return; }
    let Some(child) = child else { return; };
    let child_pid = child.pid();
    let accepted = proof.is_some_and(|proof| request_managed_shutdown(DEFAULT_DAEMON_PORT, &proof, parent, child_pid, Duration::from_millis(400)));
    let done = if accepted {
        let (lock, cv) = &*exited; let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        *cv.wait_timeout_while(guard, SHUTDOWN_GRACE, |done| !*done).unwrap_or_else(|p| p.into_inner()).0
    } else { false };
    if !done { let _ = child.kill(); }
}
#[rustfmt::skip]
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") { if !window.is_visible().unwrap_or(true) { let _ = window.hide(); } let _ = window.show(); let _ = window.unminimize(); let _ = window.set_focus(); }
}
#[rustfmt::skip]
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItemBuilder::with_id("show", "显示主窗口").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "退出桌面端").build(app)?;
    let menu = MenuBuilder::new(app).item(&show).separator().item(&quit).build()?;
    let mut tray = TrayIconBuilder::with_id("lockbay-tray").tooltip("Lockbay").menu(&menu).show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main_window(app),
            "quit" => { show_main_window(app); let _ = app.emit_to("main", QUIT_EVENT, "tray-quit"); }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| { if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event { show_main_window(tray.app_handle()); } });
    if let Some(icon) = app.default_window_icon().cloned() { tray = tray.icon(icon); }
    let _ = tray.build(app)?;
    Ok(())
}
#[rustfmt::skip]
pub fn run() {
    let initial_script = build_auth_init_script(None, None, !tauri::is_dev());
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main_window(app)))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("lockbay-init").js_init_script(initial_script).build())
        .setup(|app| { let _ = setup_tray(app); let handle = app.handle().clone(); let reverify_handle = handle.clone(); let _ = app.listen("lockbay://request-reverify", move |_| request_reverify(&reverify_handle)); tauri::async_runtime::spawn_blocking(move || run_bootstrap(handle)); Ok(()) })
        .on_page_load(|webview, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished || webview.label() != "main" { return; }
            let dev = tauri::is_dev();
            if !is_allowed_page_url(payload.url().as_str(), dev) {
                let mut state = lock_state();
                state.token = None; state.proof = None; state.generation = state.generation.wrapping_add(1);
                return;
            }
            let app = webview.app_handle().clone();
            let (generation, terminated, failure, managed, bootstrapping) = {
                let mut state = lock_state();
                state.token = None; state.proof = None; state.generation = state.generation.wrapping_add(1);
                (state.generation, state.terminated, state.failure.clone(), state.managed, state.bootstrapping)
            };
            let _ = webview.eval(clear_credentials_script(!dev));
            if terminated { if let Some(reason) = failure { let _ = webview.eval(issue_script(&reason, true, managed)); emit_issue(&app, reason, true); } return; }
            if dev {
                if let Some(token) = read_daemon_token().filter(|_| probe_daemon_listening(DEFAULT_DAEMON_PORT)) { publish_token(&app, token, None, false, None, None); }
                return;
            }
            if bootstrapping { return; }
            tauri::async_runtime::spawn_blocking(move || revalidate_ownership(app, generation));
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app_handle, event| if let RunEvent::Exit = event { shutdown_on_exit(); });
}
