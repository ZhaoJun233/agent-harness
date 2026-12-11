use crate::{
    api::{App, workspace_id},
    events::Event,
    security::ApiError,
    task_request::{decode_create, decode_retry},
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use lockbay_core::SafeId;
use lockbay_runtime::tasks::{TaskBoard, TaskDeletedPayload};

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/workspaces/{ws_id}/tasks", get(list).post(create))
        .route("/api/workspaces/{ws_id}/tasks/{task_id}/retry", post(retry))
        .route("/api/workspaces/{ws_id}/tasks/{task_id}", delete(remove))
        .route("/api/workspaces/{ws_id}/tasks/{task_id}/log", get(log))
}

fn task_id(raw: &str) -> Result<SafeId, ApiError> {
    raw.parse().map_err(|e: lockbay_core::InvalidId| {
        ApiError::new(StatusCode::BAD_REQUEST, format!("path.task_id: {e}"))
    })
}

async fn list(State(app): State<App>, Path(ws): Path<String>) -> Result<Response, ApiError> {
    let ws = workspace_id(ws)?;
    let tasks = app
        .on_board(ws, move |scope| {
            Ok(TaskBoard::new(scope.root(), &scope.agents()).list()?)
        })
        .await?;
    Ok(Json(tasks).into_response())
}

async fn create(
    State(app): State<App>,
    Path(ws): Path<String>,
    body: Result<Json<serde_json::Value>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(raw) =
        body.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "body: Invalid request payload"))?;
    let input = decode_create(raw)?;
    let owner = ws.clone();
    let ws = workspace_id(ws)?;
    let events = app.events.clone();
    let created = app
        .on_board(ws, move |scope| {
            let task = TaskBoard::new(scope.root(), &scope.agents()).create(input)?;
            let payload = serde_json::to_value(&task).map_err(|_| ApiError::internal())?;
            let _ = events.send(Event::TaskUpdated {
                workspace_id: owner,
                payload,
            });
            Ok(task)
        })
        .await?;
    Ok(Json(created).into_response())
}

async fn retry(
    State(app): State<App>,
    Path((ws, raw_id)): Path<(String, String)>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let id = task_id(&raw_id)?;
    let input = decode_retry(&body)?;
    let owner = ws.clone();
    let ws = workspace_id(ws)?;
    let events = app.events.clone();
    let updated = app
        .on_board(ws, move |scope| {
            let task = TaskBoard::new(scope.root(), &scope.agents()).retry(&id, input)?;
            let payload = serde_json::to_value(&task).map_err(|_| ApiError::internal())?;
            let _ = events.send(Event::TaskUpdated {
                workspace_id: owner,
                payload,
            });
            Ok(task)
        })
        .await?;
    Ok(Json(updated).into_response())
}

async fn remove(
    State(app): State<App>,
    Path((ws, raw_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let id = task_id(&raw_id)?;
    let owner = ws.clone();
    let ws = workspace_id(ws)?;
    let events = app.events.clone();
    let deleted = app
        .on_board(ws, move |scope| {
            let (result, updates) = TaskBoard::new(scope.root(), &scope.agents()).delete(&id)?;
            for payload in updates {
                let _ = events.send(Event::TaskUpdated {
                    workspace_id: owner.clone(),
                    payload,
                });
            }
            let _ = events.send(Event::TaskDeleted {
                workspace_id: owner,
                payload: TaskDeletedPayload {
                    task_id: result.task_id.clone(),
                },
            });
            Ok(result)
        })
        .await?;
    Ok(Json(deleted).into_response())
}

async fn log(
    State(app): State<App>,
    Path((ws, raw_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let id = task_id(&raw_id)?;
    let ws = workspace_id(ws)?;
    let result = app
        .on_board(ws, move |scope| {
            Ok(TaskBoard::new(scope.root(), &scope.agents()).read_log(&id)?)
        })
        .await?;
    Ok(Json(result).into_response())
}
