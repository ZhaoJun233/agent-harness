use super::{BrowserStatus, executables::SearchPath};
use std::path::PathBuf;

#[cfg(windows)]
fn locate(search: &SearchPath) -> Option<(&'static str, PathBuf)> {
    const BROWSERS: [(&str, &str, &str); 3] = [
        (
            "Microsoft Edge",
            "msedge.exe",
            "Microsoft/Edge/Application/msedge.exe",
        ),
        (
            "Google Chrome",
            "chrome.exe",
            "Google/Chrome/Application/chrome.exe",
        ),
        (
            "Chromium",
            "chromium.exe",
            "Chromium/Application/chrome.exe",
        ),
    ];
    for (name, _, rel) in BROWSERS {
        for var in ["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"] {
            if let Some(base) = std::env::var_os(var)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
            {
                let p = base.join(rel);
                if p.is_file()
                    && let Ok(p) = dunce::canonicalize(p)
                {
                    return Some((name, p));
                }
            }
        }
    }
    BROWSERS
        .into_iter()
        .find_map(|(name, exe, _)| search.browser(exe).map(|p| (name, p)))
}

#[cfg(target_os = "macos")]
fn locate(search: &SearchPath) -> Option<(&'static str, PathBuf)> {
    for (name, bin) in [
        ("Microsoft Edge", "microsoft-edge"),
        ("Google Chrome", "google-chrome"),
        ("Chromium", "chromium"),
    ] {
        let app = PathBuf::from(format!("/Applications/{name}.app/Contents/MacOS/{name}"));
        if app.is_file() {
            return Some((name, app));
        }
        if let Some(p) = search.browser(bin) {
            return Some((name, p));
        }
    }
    None
}

#[cfg(not(any(windows, target_os = "macos")))]
fn locate(search: &SearchPath) -> Option<(&'static str, PathBuf)> {
    [
        ("Google Chrome", "google-chrome"),
        ("Google Chrome", "google-chrome-stable"),
        ("Microsoft Edge", "microsoft-edge"),
        ("Microsoft Edge", "microsoft-edge-stable"),
        ("Chromium", "chromium"),
        ("Chromium", "chromium-browser"),
    ]
    .into_iter()
    .find_map(|(name, bin)| search.browser(bin).map(|p| (name, p)))
}

pub fn cdp_status() -> BrowserStatus {
    let Some((name, path)) = locate(&SearchPath::from_host()) else {
        return BrowserStatus::default();
    };
    BrowserStatus {
        available: true,
        browser_name: Some(name),
        executable_path: Some(path.display().to_string()),
    }
}
