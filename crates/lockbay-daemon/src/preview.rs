use crate::{
    api::{App, workspace_id},
    security::ApiError,
    task_request::non_blank_str,
};
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    routing::{delete, get, post},
};
use lockbay_runtime::preview::{
    ClosedSession, CreateSession, DesignNote, NoteRequest, SessionInfo,
};
use serde_json::Value;

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/workspaces/{ws_id}/preview/sessions",
            get(list).post(open),
        )
        .route(
            "/api/workspaces/{ws_id}/preview/sessions/{session_id}",
            delete(close),
        )
        .route("/api/workspaces/{ws_id}/preview/design-note", post(note))
}
async fn note(
    State(app): State<App>,
    Path(raw): Path<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Json<DesignNote>, ApiError> {
    let id = workspace_id(raw.clone())?;
    let Json(value) =
        body.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "body: Invalid request payload"))?;
    let pool = app.preview.clone();
    let scope_id = id.clone();
    let (owner, job) = app
        .access(move |r| {
            let s = r.scope(scope_id)?;
            Ok((
                s.terminals(),
                pool.note_job(&raw, NoteRequest::from_body(value)?)?,
            ))
        })
        .await?;
    let mut closed = owner.closed_signal();
    let output = tokio::select! {
        biased;
        _ = closed.wait_for(|s| *s) => return Err(ApiError::new(StatusCode::CONFLICT, "Workspace session is closing")),
        out = job.run(&app.preview) => out?,
    };
    app.access(move |r| {
        let scope = r.scope(id)?;
        if owner.is_closed() {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Workspace session is closing",
            ));
        }
        Ok(Json(output.save(scope.root())?))
    })
    .await
}
async fn list(
    State(app): State<App>,
    Path(raw): Path<String>,
) -> Result<Json<Vec<SessionInfo>>, ApiError> {
    let id = workspace_id(raw.clone())?;
    let p = app.preview.clone();
    app.access(move |r| {
        r.scope(id)?;
        Ok(Json(p.list(&raw)))
    })
    .await
}
async fn open(
    State(app): State<App>,
    Path(raw): Path<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Json<SessionInfo>, ApiError> {
    let id = workspace_id(raw.clone())?;
    let Json(body) =
        body.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "body: Invalid request payload"))?;
    let m = body.as_object().ok_or_else(|| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "body: Input should be a valid dictionary or object to extract fields from",
        )
    })?;
    let target_url = non_blank_str(m, "target_url", usize::MAX)?;
    let len = target_url.chars().count();
    if len > 2048 {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!(
                "body.target_url: Value should have at most 2048 items after validation, not {len}"
            ),
        ));
    }
    let request = CreateSession { target_url };
    let p = app.preview.clone();
    app.access(move |r| {
        r.scope(id)?;
        Ok(Json(p.open(&raw, request)?))
    })
    .await
}
async fn close(
    State(app): State<App>,
    Path((raw, key)): Path<(String, String)>,
) -> Result<Json<ClosedSession>, ApiError> {
    let id = workspace_id(raw.clone())?;
    crate::manual::id(&key, "path.session_id")?;
    let p = app.preview.clone();
    let session_id = key.clone();
    let gone = app
        .access(move |r| {
            r.scope(id)?;
            Ok(p.close(&raw, &key)?)
        })
        .await?;
    gone.drain().await;
    Ok(Json(ClosedSession {
        session_id,
        closed: true,
    }))
}
