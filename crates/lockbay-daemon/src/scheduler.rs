use crate::{
    api::{App, workspace_id},
    manual::notifier,
    security::ApiError,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    routing::post,
};
use lockbay_runtime::manual::{ScheduleState, StartContext};

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/workspaces/{ws_id}/orchestrator/start", post(start))
        .route("/api/workspaces/{ws_id}/orchestrator/stop", post(stop))
}
async fn start(
    State(app): State<App>,
    Path(ws): Path<String>,
    body: Bytes,
) -> Result<Json<ScheduleState>, ApiError> {
    let owner = workspace_id(ws.clone())?;
    let notify = notifier(&app, &ws);
    let api_port = app.api_port;
    let config = crate::schedule_request::decode(&body)?;
    app.access(move |r| {
        let s = r.scope(owner)?;
        let ctx = StartContext {
            root: s.root().into(),
            workspace_id: ws,
            api_port,
            notify,
        };
        Ok(Json(s.terminals().schedule(config, ctx)?))
    })
    .await
}
async fn stop(
    State(app): State<App>,
    Path(ws): Path<String>,
) -> Result<Json<ScheduleState>, ApiError> {
    let notify = notifier(&app, &ws);
    let owner = workspace_id(ws)?;
    // 先在全局锁内校验工作区并克隆 Terminals，释放锁后再阻塞等待调度线程回收。
    let terminals = app.access(move |r| Ok(r.scope(owner)?.terminals())).await?;
    let state = tokio::task::spawn_blocking(move || terminals.stop_schedule(notify))
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(Json(state))
}
