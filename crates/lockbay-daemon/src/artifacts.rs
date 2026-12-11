use crate::{
    api::{App, workspace_id},
    events::Event,
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use lockbay_core::SafeId;
use lockbay_runtime::{
    WorkspaceAccess,
    files::{Edit, Files},
    worktrees::Worktree,
};
use serde::Deserialize;

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/workspaces/{ws_id}/files", get(list))
        .route("/api/workspaces/{ws_id}/file", get(read).put(write))
        .route("/api/workspaces/{ws_id}/worktrees/{id}/diff", get(diff))
        .route("/api/workspaces/{ws_id}/agents/{id}/diff", get(agent_diff))
        .route("/api/workspaces/{ws_id}/worktrees/{id}/merge", post(merge))
        .route("/api/workspaces/{ws_id}/worktrees/{id}", delete(remove))
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, msg)
}
fn id(raw: &str, field: &str) -> Result<SafeId, ApiError> {
    raw.parse()
        .map_err(|e: lockbay_core::InvalidId| invalid(format!("{field}: {e}")))
}

async fn scope<T: serde::Serialize + Send + 'static>(
    app: App,
    ws: String,
    f: impl FnOnce(&mut WorkspaceAccess<'_>) -> Result<T, ApiError> + Send + 'static,
) -> Result<Json<T>, ApiError> {
    let ws = workspace_id(ws)?;
    app.on_board(ws, move |s| Ok(Json(f(s)?))).await
}

#[derive(Deserialize)]
struct FileQuery {
    path: Option<String>,
    worktree_id: Option<String>,
}

impl FileQuery {
    fn files(&self, s: &WorkspaceAccess<'_>) -> Result<Files, ApiError> {
        let wt = self
            .worktree_id
            .as_deref()
            .map(|v| id(v, "query.worktree_id"))
            .transpose()?;
        Ok(Files::open(s.root(), wt.as_ref())?)
    }
}

async fn list(
    State(app): State<App>,
    Path(ws): Path<String>,
    Query(q): Query<FileQuery>,
) -> Result<Response, ApiError> {
    Ok(scope(app, ws, move |s| {
        let path = q
            .path
            .as_deref()
            .unwrap_or("")
            .parse()
            .map_err(lockbay_runtime::ArtifactError::from)?;
        Ok(q.files(s)?.list(&path)?)
    })
    .await?
    .into_response())
}
async fn read(
    State(app): State<App>,
    Path(ws): Path<String>,
    Query(q): Query<FileQuery>,
) -> Result<Response, ApiError> {
    Ok(scope(app, ws, move |s| {
        let path = q
            .path
            .as_deref()
            .ok_or_else(|| invalid("query.path: Field required"))?
            .parse()
            .map_err(lockbay_runtime::ArtifactError::from)?;
        Ok(q.files(s)?.read(&path)?)
    })
    .await?
    .into_response())
}

async fn write(
    State(app): State<App>,
    Path(ws): Path<String>,
    body: Result<Json<serde_json::Value>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(body) = body.map_err(|_| invalid("body: Invalid request payload"))?;
    let b = crate::edit_request::decode(body)?;
    Ok(scope(app, ws, move |s| {
        let path = b
            .path
            .parse()
            .map_err(lockbay_runtime::ArtifactError::from)?;
        Ok(Files::open(s.root(), b.worktree.as_ref())?.write(
            &path,
            &Edit {
                content: b.content,
                expected_etag: b.etag,
                force_overwrite: b.force,
            },
        )?)
    })
    .await?
    .into_response())
}

async fn diff(
    State(app): State<App>,
    Path((ws, raw)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let wt = id(&raw, "path.worktree_id")?;
    Ok(scope(app, ws, move |s| {
        Ok(Worktree::locate(s.root(), &wt)?.diff()?)
    })
    .await?
    .into_response())
}
async fn agent_diff(
    State(app): State<App>,
    Path((ws, raw)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let agent = id(&raw, "path.agent_id")?;
    Ok(scope(app, ws, move |s| {
        let target = s
            .agents()
            .agents
            .iter()
            .find(|a| a.agent_id == raw)
            .and_then(|a| a.worktree_id.as_ref())
            .map(|r| id(r, "worktree_id"))
            .transpose()?
            .unwrap_or(agent);
        Ok(Worktree::locate(s.root(), &target)?.diff()?)
    })
    .await?
    .into_response())
}
async fn merge(
    State(app): State<App>,
    Path((ws, raw)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let wt = id(&raw, "path.worktree_id")?;
    let events = app.events.clone();
    let owner = ws.clone();
    Ok(scope(app, ws, move |s| {
        let result = Worktree::locate(s.root(), &wt)?
            .inactive(&s.terminals())?
            .merge()?;
        if result.merged {
            let _ = events.send(Event::WorkspaceChanged {
                workspace_id: owner,
                payload: s.refresh(),
            });
        }
        Ok(result)
    })
    .await?
    .into_response())
}
async fn remove(
    State(app): State<App>,
    Path((ws, raw)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let wt = id(&raw, "path.worktree_id")?;
    let notify = crate::manual::notifier(&app, &ws);
    let events = app.events.clone();
    let owner = ws.clone();
    Ok(scope(app, ws, move |s| {
        let (result, updates) = Worktree::locate(s.root(), &wt)?
            .inactive(&s.terminals())?
            .remove()?;
        for payload in updates {
            let _ = events.send(Event::TaskUpdated {
                workspace_id: owner.clone(),
                payload,
            });
        }
        s.terminals().forget_worktree(&wt, &notify);
        Ok(result)
    })
    .await?
    .into_response())
}
