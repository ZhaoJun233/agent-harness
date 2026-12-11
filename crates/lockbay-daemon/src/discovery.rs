use crate::{
    api::{App, workspace_id},
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::get,
};
use lockbay_runtime::discovery::{self, Browse, BrowserStatus, PortList, Preset};
use serde::Deserialize;

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/workspace/browse", get(browse))
        .route("/api/presets", get(presets))
        .route("/api/workspaces/{ws_id}/preview/cdp-status", get(browser))
        .route("/api/workspaces/{ws_id}/preview/ports", get(ports))
}

#[derive(Deserialize)]
struct BrowseQuery {
    path: Option<String>,
}

async fn browse(Query(q): Query<BrowseQuery>) -> Result<Json<Browse>, ApiError> {
    Ok(Json(
        tokio::task::spawn_blocking(move || discovery::browse(q.path.as_deref()))
            .await
            .map_err(|_| ApiError::internal())??,
    ))
}
async fn presets() -> Result<Json<Vec<Preset>>, ApiError> {
    Ok(Json(
        tokio::task::spawn_blocking(discovery::cli_presets)
            .await
            .map_err(|_| ApiError::internal())?,
    ))
}

async fn check_scope(app: &App, raw: String) -> Result<(), ApiError> {
    let id = workspace_id(raw)?;
    app.access(move |r| {
        r.scope(id)?;
        Ok(())
    })
    .await
}
async fn browser(
    State(app): State<App>,
    Path(ws): Path<String>,
) -> Result<Json<BrowserStatus>, ApiError> {
    check_scope(&app, ws).await?;
    Ok(Json(
        tokio::task::spawn_blocking(discovery::cdp_status)
            .await
            .map_err(|_| ApiError::internal())?,
    ))
}
async fn ports(State(app): State<App>, Path(ws): Path<String>) -> Result<Json<PortList>, ApiError> {
    check_scope(&app, ws).await?;
    Ok(Json(discovery::preview_ports(&app.preview.ports()).await))
}
