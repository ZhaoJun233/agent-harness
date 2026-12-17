mod delta;
mod projection;
mod schema;
mod stream;
mod text;

pub(crate) use delta::DeltaRedactor;
pub(crate) use projection::{project_payload_json, project_stdout_lines};
pub(crate) use stream::{StderrCapture, StderrSummary, StreamRedactor};
pub(crate) use text::redact_text;

use serde_json::{Value, json};

pub(crate) fn stderr_payload(summary: &StderrSummary) -> Value {
    json!({
        "event": "process_stderr",
        "category": summary.category,
        "truncated": summary.truncated,
        "summary": summary.summary,
    })
}
