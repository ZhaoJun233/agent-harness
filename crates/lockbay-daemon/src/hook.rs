use crate::{
    api::App,
    manual::{id, notifier},
    security::ApiError,
    task_request::non_blank_str,
};
use axum::{
    Json,
    extract::{State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
};
use lockbay_core::SafeId;
use lockbay_runtime::manual::CheckResult;
use serde_json::Value;
use std::path::Path;

fn bad(s: &str) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, s)
}
fn optional(raw: Option<&Value>, field: &str) -> Result<Option<SafeId>, ApiError> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(v)) if v.trim().is_empty() => Ok(None),
        Some(Value::String(v)) => Ok(Some(id(v, field)?)),
        _ => Err(bad(&format!("{field}: Input should be a valid string"))),
    }
}
pub(super) async fn check(
    State(app): State<App>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Json<CheckResult>, ApiError> {
    if !matches!(
        headers
            .get("x-harness-client")
            .and_then(|v| v.to_str().ok()),
        Some("cli-hook" | "desktop-ui")
    ) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "Missing or invalid X-Harness-Client header",
        ));
    }
    if *app.stopping.borrow() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "Workspace session is closing",
        ));
    }
    let Json(v) = body.map_err(|_| bad("body: Invalid request payload"))?;
    let o = v
        .as_object()
        .ok_or_else(|| bad("body: Invalid request payload"))?;
    let owner = optional(o.get("workspace_id"), "body.workspace_id")?;
    optional(o.get("task_id"), "body.task_id")?; // Scope is assigned by the slot, never by the caller.
    let agent = id(&non_blank_str(o, "agent_id", 64)?, "body.agent_id")?;
    let cmd = non_blank_str(o, "command", 32768)?;
    let cwd = non_blank_str(o, "cwd", 4096)?;
    let bus = app.clone();
    let decision = app
        .access(move |r| {
            let unknown = || ApiError::new(StatusCode::FORBIDDEN, "Unknown or inactive workspace");
            let ws = owner
                .or_else(|| r.snapshot().active_workspace_id?.parse().ok())
                .ok_or_else(unknown)?;
            let notify = notifier(&bus, &ws.to_string());
            let s = r.scope(ws).map_err(|_| unknown())?;
            Ok(s.terminals()
                .check(&agent, cmd, (s.root(), Path::new(&cwd)), notify)?)
        })
        .await?;
    Ok(Json(decision.resolve().await))
}
