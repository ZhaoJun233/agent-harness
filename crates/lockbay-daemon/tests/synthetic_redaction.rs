mod common;

use common::{Daemon, TestResult, git};
use serde_json::json;
use std::fs;

#[tokio::test]
async fn synthetic_design_note_scrubs_persisted_fields_and_returned_prompts() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("repo");
    fs::create_dir(&root)?;
    git(&root, &["init", "-b", "main"])?;
    let daemon = Daemon::start(&root, &temp.path().join("data")).await?;
    let request = json!({
        "page_url":"http://127.0.0.1:5173/?access_token=fixturePage&view=local",
        "viewport":{"width":800,"height":600},
        "selector":"h1",
        "bounding_rect":{"x":0,"y":0,"width":40,"height":16},
        "outer_html":"<h1>api_key=fixtureHtml</h1>",
        "computed_styles":{"color":"password=fixtureStyle"},
        "user_note":"keep-note Bearer fixtureNote",
        "console_errors":["keep-console __harness_preview_auth_8765=fixtureConsole"],
        "source_hint":{"file_name":"fixtureSource/.env.local/main","line_number":3},
        "include_screenshot":false,
        "include_cdp_logs":false
    });
    let response = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/preview/design-note", daemon.ws_id),
            Some(request),
            &[],
        )
        .await?;
    assert_eq!(response.status, 200);
    let note = response.json()?;
    assert_eq!(note["capture_status"], "skipped");
    let path = note["rel_path"].as_str().ok_or("note path")?;
    assert!(lockbay_core::is_valid_design_note(path));
    let saved = fs::read_to_string(root.join(path))?;
    for literal in [
        "access_token=[REDACTED]&view=local",
        "api_key=[REDACTED]",
        "password=[REDACTED]",
        "keep-note Bearer [REDACTED]",
        "keep-console __harness_preview_auth_8765=[REDACTED]",
        "[REDACTED]:3",
    ] {
        assert!(saved.contains(literal), "missing {literal}");
    }
    for marker in [
        "fixturePage",
        "fixtureHtml",
        "fixtureStyle",
        "fixtureNote",
        "fixtureConsole",
        "fixtureSource",
    ] {
        assert!(!saved.contains(marker), "persisted {marker}");
        assert!(!response.text.contains(marker), "returned {marker}");
    }
    assert!(response.text.contains("keep-note Bearer [REDACTED]"));
    daemon.stop().await
}
