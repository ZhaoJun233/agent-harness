use crate::{
    api::{App, workspace_id},
    goals::{parse_goal_id, workspace_root_and_terminals},
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
    routing::{get, post},
};
use lockbay_runtime::kernel::{DesktopReplyAskRequest, ProcessAskView, VerdictView};
use serde::Deserialize;

#[derive(Deserialize)]
struct AsksQuery {
    open_only: Option<bool>,
}

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/workspaces/{ws_id}/goals/{goal_id}/asks",
            get(list_asks),
        )
        .route(
            "/api/workspaces/{ws_id}/goals/{goal_id}/verdicts",
            get(list_verdicts),
        )
        .route(
            "/api/workspaces/{ws_id}/asks/{ask_id}/reply",
            post(reply_ask),
        )
}

async fn list_asks(
    State(app): State<App>,
    Path((raw_ws, raw_goal)): Path<(String, String)>,
    Query(q): Query<AsksQuery>,
) -> Result<Json<Vec<ProcessAskView>>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let gid = parse_goal_id(raw_goal)?;
    let open_only = q.open_only.unwrap_or(false);
    let (root, _) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let list = tokio::task::spawn_blocking(move || kernel.list_asks(&root, &gid, open_only))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(list))
}

async fn reply_ask(
    State(app): State<App>,
    Path((raw_ws, ask_id)): Path<(String, String)>,
    body: Result<Json<DesktopReplyAskRequest>, JsonRejection>,
) -> Result<Json<ProcessAskView>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let Json(req) =
        body.map_err(|err| ApiError::new(StatusCode::BAD_REQUEST, format!("body: {err}")))?;
    let (root, _) = workspace_root_and_terminals(&app, ws.clone()).await?;
    let kernel = app.kernel.clone();
    let ws_str = ws.to_string();
    let view = tokio::task::spawn_blocking(move || {
        kernel.reply_ask_desktop(&ws_str, &root, &ask_id, &req.answer)
    })
    .await
    .map_err(|_| ApiError::internal())??;
    Ok(Json(view))
}

async fn list_verdicts(
    State(app): State<App>,
    Path((raw_ws, raw_goal)): Path<(String, String)>,
) -> Result<Json<Vec<VerdictView>>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let gid = parse_goal_id(raw_goal)?;
    let (root, _) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let list = tokio::task::spawn_blocking(move || kernel.list_verdicts(&root, &gid))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(list))
}
