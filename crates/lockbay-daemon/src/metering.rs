use crate::{
    api::{App, workspace_id},
    manual::{id, notifier},
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::Response,
    routing::post,
};
use lockbay_runtime::{
    manual::{MeterEvent, MeterStatus},
    tasks::{
        TaskBoard,
        usage::{Limits, Receipt},
    },
};
use serde::Deserialize;

pub(super) enum Phase {
    Starting,
    Ready(uuid::Uuid),
    Active,
    Paused,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Control {
    Handshake {},
    Activate { challenge: String },
    Pause {},
}

fn unavailable() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, "Gateway admission paused")
}

async fn control(
    State(app): State<App>,
    body: Result<Json<Control>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let managed = app
        .auth
        .managed
        .clone()
        .ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "Managed gateway disabled"))?;
    // Serialize the transition and admission checks with the same registry lock.
    // Pausing is terminal for this daemon generation, even for delayed activations.
    app.access(move |registry| {
        let mut phase = managed.lock().map_err(|_| ApiError::internal())?;
        match body {
            Ok(Json(Control::Handshake {})) if matches!(*phase, Phase::Starting) => {
                let nonce = uuid::Uuid::new_v4();
                *phase = Phase::Ready(nonce);
                return Ok(Json(serde_json::json!({"challenge": nonce.to_string()})));
            }
            Ok(Json(Control::Activate { challenge }))
                if matches!(*phase, Phase::Ready(nonce) if nonce.to_string() == challenge) => {
                *phase = Phase::Active;
                return Ok(Json(serde_json::json!({"paused":false})));
            }
            _ => {}
        }
        *phase = Phase::Paused;
        for terminal in registry.terminal_handles() {
            terminal.invalidate_heartbeats();
        }
        if matches!(body, Ok(Json(Control::Pause {}))) {
            tracing::info!("managed gateway paused by control request");
            Ok(Json(serde_json::json!({"paused":true})))
        } else {
            tracing::warn!("managed gateway handshake failed; admission paused");
            eprintln!("lockbay: gateway handshake failed");
            Err(unavailable())
        }
    }).await
}

#[derive(Deserialize)]
pub(super) struct Creation {
    #[serde(default)]
    pub usage_limits: Limits,
    #[serde(flatten)]
    pub fields: serde_json::Map<String, serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Page {
    #[serde(default)]
    offset: u32,
}

pub(super) async fn receipts(
    State(app): State<App>,
    Path((ws, task)): Path<(String, String)>,
    query: Result<axum::extract::Query<Page>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Vec<Receipt>>, ApiError> {
    let page =
        query.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "Invalid receipt offset"))?;
    let task = id(&task, "path.task_id")?.to_string();
    app.on_board(workspace_id(ws)?, move |scope| {
        Ok(Json(
            TaskBoard::new(scope.root(), &scope.agents()).receipts(&task, page.offset)?,
        ))
    })
    .await
}

pub(super) fn gateway(app: App) -> Router<App> {
    Router::new()
        .route("/api/usage/gateway", post(control))
        .route(
            "/api/workspaces/{ws_id}/tasks/{task_id}/usage/events",
            post(event),
        )
        .layer(DefaultBodyLimit::max(4096))
        .route_layer(middleware::from_fn_with_state(app, guard))
}

async fn guard(State(app): State<App>, request: Request, next: Next) -> Result<Response, ApiError> {
    let headers = request.headers();
    if !app.auth.verify_meter(headers) {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "Gateway authorization required",
        ));
    }
    if headers.contains_key(header::ORIGIN)
        || headers
            .get("x-lockbay-client")
            .is_none_or(|value| value != "usage-gateway")
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "Gateway client required",
        ));
    }
    Ok(next.run(request).await)
}

async fn access(
    app: App,
    (workspace, task): (String, String),
    event: Option<MeterEvent>,
) -> Result<Json<MeterStatus>, ApiError> {
    let notify = notifier(&app, &workspace);
    let task = id(&task, "path.task_id")?.to_string();
    let managed = app.auth.managed.clone();
    app.on_board(workspace_id(workspace)?, move |scope| {
        if matches!(
            event,
            Some(MeterEvent::Heartbeat { .. } | MeterEvent::Begin { .. })
        ) && let Some(state) = managed
            && !matches!(
                *state.lock().map_err(|_| ApiError::internal())?,
                Phase::Active
            )
        {
            return Err(unavailable());
        }
        Ok(Json(scope.terminals().metering(
            scope.root(),
            &task,
            event,
            notify,
        )?))
    })
    .await
}

pub(super) async fn status(
    State(app): State<App>,
    Path(path): Path<(String, String)>,
) -> Result<Json<MeterStatus>, ApiError> {
    access(app, path, None).await
}

async fn event(
    State(app): State<App>,
    Path(path): Path<(String, String)>,
    body: Result<Json<MeterEvent>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<MeterStatus>, ApiError> {
    let Json(event) =
        body.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "Invalid gateway event"))?;
    access(app, path, Some(event)).await
}
