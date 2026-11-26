use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_shell::{process::CommandChild, ShellExt};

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
        while rx.recv().await.is_some() {}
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
