use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Deserialize, JsonSchema)]
pub struct Viewport {
    pub width: i64,
    pub height: i64,
}
#[derive(Clone, Deserialize, JsonSchema)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
#[derive(Clone, Deserialize, JsonSchema)]
pub struct Hint {
    pub file_name: String,
    pub line_number: Option<i64>,
    pub column_number: Option<i64>,
    pub component_name: Option<String>,
}
#[derive(Clone, Deserialize, JsonSchema)]
pub struct NoteRequest {
    #[serde(default)]
    pub page_url: String,
    pub viewport: Viewport,
    pub selector: String,
    #[serde(default)]
    pub outer_html: String,
    #[serde(default)]
    pub computed_styles: BTreeMap<String, String>,
    pub bounding_rect: Rect,
    #[serde(default)]
    pub text_summary: String,
    pub source_hint: Option<Hint>,
    #[serde(default)]
    pub console_errors: Vec<String>,
    pub user_note: String,
    pub session_id: Option<String>,
    #[serde(default)]
    pub include_screenshot: bool,
    #[serde(default)]
    pub include_cdp_logs: bool,
    #[serde(default)]
    pub scroll_x: i64,
    #[serde(default)]
    pub scroll_y: i64,
}
#[derive(Serialize, JsonSchema)]
pub struct DesignNote {
    pub note_id: String,
    pub rel_path: String,
    pub terminal_prompt: String,
    pub task_title: String,
    pub task_prompt: String,
    pub screenshot_rel_path: Option<String>,
    pub cdp_console_errors: Vec<String>,
    pub cdp_network_errors: Vec<String>,
    pub capture_status: &'static str,
    pub capture_warning: Option<String>,
}
