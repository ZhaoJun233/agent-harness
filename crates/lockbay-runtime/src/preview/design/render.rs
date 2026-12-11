use super::{
    Capture,
    wire::{DesignNote, Hint, NoteRequest},
};
use std::path::Path;
fn inline(s: &str, max: usize) -> String {
    let plain = lockbay_core::strip_ansi(&s.replace('\r', " "));
    let text = plain
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if text.chars().count() <= max {
        text
    } else {
        format!(
            "{}...",
            text.chars().take(max - 3).collect::<String>().trim_end()
        )
    }
}
fn md(s: &str, n: usize) -> String {
    inline(s, n).replace('`', "'")
}
fn source(h: &Hint) -> String {
    let mut loc = md(&h.file_name, 1024);
    if let Some(n) = h.line_number {
        loc.push_str(&format!(":{n}"));
        if let Some(c) = h.column_number {
            loc.push_str(&format!(":{c}"));
        }
    }
    match &h.component_name {
        Some(c) if !c.is_empty() => format!("`{}` ({loc})", md(c, 256)),
        _ => format!("`{loc}`"),
    }
}
fn ref_path(path: &Path, rel: &str) -> String {
    let v = path.join(rel).to_string_lossy().replace('\\', "/");
    if v.chars()
        .all(|c| c.is_alphanumeric() || "_./:-".contains(c))
    {
        v
    } else {
        serde_json::Value::String(v).to_string()
    }
}
pub(super) fn render(
    root: &Path,
    r: &NoteRequest,
    id: String,
    shot: Option<String>,
    cap: Capture,
) -> (DesignNote, String) {
    let rel = format!(".harness/design-notes/{id}.md");
    let page = md(&r.page_url, 2048);
    let selector = md(&r.selector, 2048);
    let hint = r.source_hint.as_ref().map(source);
    let change = r.user_note.trim();
    let rect = &r.bounding_rect;
    let mut lines = vec![
        format!("# Design Note `{id}`"),
        String::new(),
        format!("- **Created At**: {}", chrono::Utc::now().to_rfc3339()),
        format!("- **Page URL**: `{page}`"),
        format!(
            "- **Viewport**: {} x {}",
            r.viewport.width, r.viewport.height
        ),
        format!("- **Selector**: `{selector}`"),
        format!(
            "- **Source Hint**: {}",
            hint.as_deref().unwrap_or("Unavailable")
        ),
        format!(
            "- **Bounding Rect**: x={:.2}, y={:.2}, w={:.2}, h={:.2}",
            rect.x, rect.y, rect.width, rect.height
        ),
        String::new(),
        "## Requested Change".into(),
        String::new(),
        change.into(),
    ];
    let mut section = |name: &str, content: Vec<String>| {
        if !content.is_empty() {
            lines.extend([String::new(), format!("## {name}"), String::new()]);
            lines.extend(content);
        }
    };
    let summary = md(&r.text_summary, 2000);
    section(
        "Text Summary",
        (!summary.is_empty())
            .then_some(summary)
            .into_iter()
            .collect(),
    );
    section(
        "Computed Styles",
        r.computed_styles
            .iter()
            .filter_map(|(k, v)| {
                let k = md(k, 64);
                (!k.is_empty()).then(|| format!("- `{k}`: `{}`", md(v, 512)))
            })
            .collect(),
    );
    let html = r.outer_html.trim();
    if !html.is_empty() {
        let longest = html.split(|c| c != '`').map(str::len).max().unwrap_or(0);
        let fence = "`".repeat(3.max(longest + 1));
        section(
            "Outer HTML",
            vec![format!("{fence}html"), html.into(), fence],
        );
    }
    section(
        "Recent Console Errors",
        r.console_errors
            .iter()
            .map(|s| md(s, 400))
            .filter(|s| !s.is_empty())
            .map(|s| format!("- `{s}`"))
            .collect(),
    );
    if let Some(p) = &shot {
        section(
            "Visual Screenshot (CDP)",
            vec![format!("- **Screenshot**: `{p}`")],
        );
    }
    section(
        "CDP Console & Network Logs",
        [("console", &cap.console), ("network", &cap.network)]
            .into_iter()
            .flat_map(|(k, list)| {
                list.iter()
                    .map(move |s| format!("- [{k}] `{}`", md(s, 400)))
            })
            .collect(),
    );
    let shot_term = shot
        .as_ref()
        .map(|p| format!(" (screenshot: {})", ref_path(root, p)))
        .unwrap_or_default();
    let shot_task = shot
        .as_ref()
        .map(|p| format!("\nScreenshot: `{p}`"))
        .unwrap_or_default();
    let src = hint
        .map(|s| format!("\nSource hint: {s}"))
        .unwrap_or_default();
    let result = DesignNote {
        note_id: id,
        terminal_prompt: format!(
            "Inspect {}{shot_term} and update UI element '{}': {}",
            ref_path(root, &rel),
            inline(&r.selector, 96),
            inline(change, 200)
        ),
        task_title: inline(&format!("UI: {change}"), 120),
        task_prompt: format!(
            "Read `{rel}` for full DOM, computed styles, and console context.\nPage: {page}\nSelector: `{selector}`{src}{shot_task}\n\nRequested change:\n{change}"
        ),
        rel_path: rel,
        screenshot_rel_path: shot,
        cdp_console_errors: cap.console,
        cdp_network_errors: cap.network,
        capture_status: cap.status,
        capture_warning: cap.warning,
    };
    (result, lines.join("\n") + "\n")
}
