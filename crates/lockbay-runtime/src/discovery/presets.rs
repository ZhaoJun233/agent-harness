use super::{Preset, executables::SearchPath};
use std::path::PathBuf;

fn shell(search: &SearchPath) -> (String, Option<PathBuf>) {
    #[cfg(windows)]
    let (names, fallback) = (["pwsh", "powershell", "cmd.exe"], "cmd.exe");
    #[cfg(not(windows))]
    let (names, fallback) = {
        if let Ok(name) = std::env::var("SHELL")
            && let Some(p) = search.cli(&name)
            && let Some(f) = p.file_name().and_then(|f| f.to_str())
        {
            return (f.to_owned(), Some(p));
        }
        (["bash", "zsh", "sh"], "sh")
    };
    names
        .into_iter()
        .find_map(|name| search.cli(name).map(|p| (name.to_owned(), Some(p))))
        .unwrap_or_else(|| (fallback.into(), None))
}

fn item(id: &'static str, label: &'static str, name: String, path: Option<PathBuf>) -> Preset {
    Preset {
        preset_id: id,
        label,
        executable: name,
        available: path.is_some(),
        resolved_path: path.map(|p| p.display().to_string()),
    }
}

pub fn cli_presets() -> Vec<Preset> {
    let search = SearchPath::from_host();
    let mut result: Vec<_> = [
        ("claude", "Claude Code"),
        ("codex", "OpenAI Codex"),
        ("gemini", "Gemini CLI"),
    ]
    .into_iter()
    .map(|(id, label)| item(id, label, id.into(), search.cli(id)))
    .collect();
    let (name, path) = shell(&search);
    result.push(item("shell", "Interactive Shell", name, path));
    result.push(Preset {
        preset_id: "custom",
        label: "Custom Command",
        executable: "custom".into(),
        available: true,
        resolved_path: None,
    });
    result
}
