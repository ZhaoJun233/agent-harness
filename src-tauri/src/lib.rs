use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

// 持有 CommandChild 维持应用生命周期内的句柄管理，退出时由 --parent-pid 看门狗触发后端优雅关机
#[allow(dead_code)]
struct SidecarGuard(Mutex<Option<CommandChild>>);

fn spawn_backend_sidecar(app: &tauri::App) -> Result<CommandChild, Box<dyn std::error::Error>> {
    let parent_pid = std::process::id().to_string();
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
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stderr(line) => {
                    eprintln!("[sidecar stderr] {}", String::from_utf8_lossy(&line));
                }
                CommandEvent::Error(err) => {
                    eprintln!("[sidecar error] {err}");
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("[sidecar terminated] {:?}", payload);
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
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let child = if !cfg!(debug_assertions) {
                Some(spawn_backend_sidecar(app)?)
            } else {
                None
            };
            app.manage(SidecarGuard(Mutex::new(child)));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
