use crate::{
    api::{App, workspace_id},
    goals::workspace_root_and_terminals,
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use lockbay_runtime::skills::SkillIndex;

pub(super) fn routes() -> Router<App> {
    Router::new().route("/api/workspaces/{ws_id}/skills", get(list_skills))
}

async fn list_skills(
    State(app): State<App>,
    Path(raw_ws): Path<String>,
) -> Result<Json<SkillIndex>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let (root, _) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let index = tokio::task::spawn_blocking(move || kernel.skills_index(&root))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(index))
}
