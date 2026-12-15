use crate::{
    api::{App, workspace_id},
    goals::{parse_goal_id, workspace_root_and_terminals},
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::get,
};
use lockbay_core::ProcessId;
use lockbay_runtime::kernel::{ProcessLogView, ProcessReviewView, ProcessUsageView, ProcessView};

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/workspaces/{ws_id}/goals/{goal_id}/processes",
            get(list_processes),
        )
        .route(
            "/api/workspaces/{ws_id}/processes/{proc_id}/log",
            get(process_log),
        )
        .route(
            "/api/workspaces/{ws_id}/processes/{proc_id}/review",
            get(process_review),
        )
        .route(
            "/api/workspaces/{ws_id}/processes/{proc_id}/usage",
            get(process_usage),
        )
}

pub(super) fn parse_process_id(raw: String) -> Result<ProcessId, ApiError> {
    raw.parse().map_err(|err: lockbay_core::InvalidId| {
        ApiError::new(StatusCode::BAD_REQUEST, format!("path.proc_id: {err}"))
    })
}

async fn list_processes(
    State(app): State<App>,
    Path((raw_ws, raw_goal)): Path<(String, String)>,
) -> Result<Json<Vec<ProcessView>>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let gid = parse_goal_id(raw_goal)?;
    let (root, _) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let list = tokio::task::spawn_blocking(move || kernel.list_processes(&root, &gid))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(list))
}

async fn process_log(
    State(app): State<App>,
    Path((raw_ws, raw_proc)): Path<(String, String)>,
) -> Result<Json<ProcessLogView>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let pid = parse_process_id(raw_proc)?;
    let (root, terminals) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let view = tokio::task::spawn_blocking(move || kernel.process_log(&root, &terminals, &pid))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(view))
}

async fn process_review(
    State(app): State<App>,
    Path((raw_ws, raw_proc)): Path<(String, String)>,
) -> Result<Json<ProcessReviewView>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let pid = parse_process_id(raw_proc)?;
    let (root, terminals) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let view = tokio::task::spawn_blocking(move || kernel.process_review(&root, &terminals, &pid))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(view))
}

async fn process_usage(
    State(app): State<App>,
    Path((raw_ws, raw_proc)): Path<(String, String)>,
) -> Result<Json<ProcessUsageView>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let pid = parse_process_id(raw_proc)?;
    let (root, _) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let view = tokio::task::spawn_blocking(move || kernel.process_usage(&root, &pid))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(view))
}
