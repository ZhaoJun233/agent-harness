use crate::security::{self, ApiError};
use axum::{
    Json, Router,
    extract::{Path, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use lockbay_core::SafeId;
use lockbay_runtime::{Agents, Change, Health, Mutation, Registry, Snapshot};
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

#[derive(Clone)]
pub(super) struct App {
    registry: Arc<Mutex<Registry>>,
    pub(super) events: broadcast::Sender<crate::events::Event>,
    pub(super) parent_pid: Option<u32>,
    pub(super) api_port: u16,
    pub(super) preview: Arc<lockbay_runtime::preview::PreviewPool>,
    pub(super) stopping: tokio::sync::watch::Sender<bool>,
}

impl App {
    pub(super) async fn on_board<T: Send + 'static>(
        &self,
        ws: SafeId,
        f: impl FnOnce(&mut lockbay_runtime::WorkspaceAccess<'_>) -> Result<T, ApiError>
        + Send
        + 'static,
    ) -> Result<T, ApiError> {
        self.access(move |r| {
            let mut scope = r.scope(ws)?;
            scope.terminals().with_board(|| f(&mut scope))
        })
        .await
    }
    pub(super) async fn shutdown(&self) {
        self.stopping.send_replace(true);
        let registry = self.registry.clone();
        let preview = self.preview.clone();
        if let Ok(gone) = tokio::task::spawn_blocking(move || {
            registry
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .close_terminals();
            preview.retire(None)
        })
        .await
        {
            gone.drain().await;
        }
    }
    pub(super) async fn access<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Registry) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let registry = self.registry.clone();
        let stopping = self.stopping.clone();
        tokio::task::spawn_blocking(move || {
            let mut registry = registry.lock().map_err(|_| ApiError::internal())?;
            if *stopping.borrow() {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "Workspace session is closing",
                ));
            }
            f(&mut registry)
        })
        .await
        .map_err(|_| ApiError::internal())?
    }

    async fn change(self, op: Change) -> Result<Response, ApiError> {
        let events = self.events.clone();
        let preview = self.preview.clone();
        let (response, gone) = self
            .access(move |registry| {
                let (snapshot, response, retired) = match registry.change(op)? {
                    Mutation::Updated(s) => {
                        let response = Json(&s).into_response();
                        (s, response, None)
                    }
                    Mutation::Closed(c, s, slots) => {
                        let id = c.workspace_id.clone();
                        (s, Json(c).into_response(), Some((id, slots)))
                    }
                };
                let gone = retired.as_ref().map(|(id, _)| preview.retire(Some(id)));
                // Under the registry lock: subscribers observe commit order even with concurrent HTTP clients.
                let _ = events.send(crate::events::Event::WorkspacesChanged { payload: snapshot });
                if let Some((id, slots)) = retired {
                    for slot in slots {
                        let _ = events.send(crate::events::Event::AgentStatus {
                            workspace_id: id.clone(),
                            payload: slot,
                        });
                    }
                }
                Ok((response, gone))
            })
            .await?;
        if let Some(gone) = gone {
            gone.drain().await;
        }
        Ok(response)
    }
}

pub(super) fn router(registry: Registry, parent_pid: Option<u32>, api_port: u16) -> (Router, App) {
    let state = App {
        registry: Arc::new(Mutex::new(registry)),
        events: broadcast::channel(1024).0,
        parent_pid,
        api_port,
        preview: Arc::new(lockbay_runtime::preview::PreviewPool::new(
            api_port,
            &security::ORIGINS,
        )),
        stopping: tokio::sync::watch::channel(false).0,
    };
    let protected = Router::new()
        .route("/api/workspaces", get(snapshot).post(open))
        .route("/api/workspaces/{ws_id}/focus", post(focus))
        .route("/api/workspaces/{ws_id}", delete(close))
        .route("/api/workspaces/{ws_id}/agents", get(agents))
        .merge(crate::artifacts::routes())
        .merge(crate::tasks::routes())
        .merge(crate::discovery::routes())
        .merge(crate::manual::routes())
        .merge(crate::scheduler::routes())
        .merge(crate::preview::routes())
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_desktop,
        ));
    let router = protected
        .route("/api/policy/check", post(crate::hook::check))
        .route("/api/health", get(health))
        .route("/ws/events", get(crate::events::upgrade))
        .route(
            "/ws/terminal/{ws_id}/{agent_id}",
            get(crate::terminal::upgrade),
        )
        .fallback(|| async { ApiError::new(StatusCode::NOT_FOUND, "Not Found") })
        .method_not_allowed_fallback(|| async {
            ApiError::new(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed")
        })
        .layer(security::cors())
        .layer(middleware::from_fn(security::local_host))
        .with_state(state.clone());
    (router, state)
}

async fn require_desktop(
    State(app): State<App>,
    req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    security::desktop(req.headers(), app.parent_pid)?;
    if *app.stopping.borrow() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "Workspace session is closing",
        ));
    }
    Ok(next.run(req).await)
}

async fn health(State(app): State<App>) -> Result<Json<Health>, ApiError> {
    let pid = app.parent_pid;
    app.access(move |r| Ok(Json(r.health(pid)))).await
}

async fn snapshot(State(app): State<App>) -> Result<Json<Snapshot>, ApiError> {
    app.access(|r| Ok(Json(r.snapshot()))).await
}

async fn agents(State(app): State<App>, Path(raw): Path<String>) -> Result<Json<Agents>, ApiError> {
    let id = workspace_id(raw)?;
    app.access(move |r| Ok(Json(r.scope(id)?.agents()))).await
}

async fn open(
    State(app): State<App>,
    body: Result<Json<serde_json::Value>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, ApiError> {
    let bad = |msg| ApiError::new(StatusCode::BAD_REQUEST, msg);
    let Json(body) = body.map_err(|_| bad("body: Invalid request payload"))?;
    let fields = body.as_object().ok_or_else(|| {
        bad("body: Input should be a valid dictionary or object to extract fields from")
    })?;
    let value = fields
        .get("repo_root")
        .ok_or_else(|| bad("body.repo_root: Field required"))?;
    let root = value
        .as_str()
        .ok_or_else(|| bad("body.repo_root: Input should be a valid string"))?;
    if root.is_empty() {
        return Err(bad(
            "body.repo_root: String should have at least 1 character",
        ));
    }
    if root.trim().is_empty() {
        return Err(bad(
            "body.repo_root: Value error, Value must not be empty or whitespace-only",
        ));
    }
    if root.chars().count() > 4096 {
        return Err(bad(
            "body.repo_root: String should have at most 4096 characters",
        ));
    }
    app.change(Change::Open(root.into())).await
}

pub(super) fn workspace_id(raw: String) -> Result<SafeId, ApiError> {
    raw.parse().map_err(|err: lockbay_core::InvalidId| {
        ApiError::new(StatusCode::BAD_REQUEST, format!("path.ws_id: {err}"))
    })
}

async fn focus(State(app): State<App>, Path(raw): Path<String>) -> Result<Response, ApiError> {
    app.change(Change::Focus(workspace_id(raw)?)).await
}
async fn close(State(app): State<App>, Path(raw): Path<String>) -> Result<Response, ApiError> {
    app.change(Change::Close(workspace_id(raw)?)).await
}
