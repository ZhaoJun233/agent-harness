use super::{invalid, workspace_root_and_terminals};
use crate::{
    api::{App, workspace_id},
    kernel_maint::effective_ttl,
    observability::log_settings,
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, Path, Query, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::StatusCode,
    routing::{get, post},
};
use lockbay_runtime::{
    kernel::{DEFAULT_WORKTREE_TTL_SECS, Simulation, SimulationRequest, UsageQuery, UsageSummary},
    personal::{DefaultsPatch, UiDefaults, UiDefaultsError},
};
use schemars::JsonSchema;
use serde::Serialize;
use std::{collections::BTreeMap, path::PathBuf};

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/workspaces/{ws_id}/usage/summary", get(usage))
        .route("/api/diagnostics", get(diagnostics))
        .route(
            "/api/policy/simulate",
            post(simulate).layer(DefaultBodyLimit::max(8192)),
        )
        .route(
            "/api/settings/defaults",
            get(defaults)
                .patch(update)
                .layer(DefaultBodyLimit::max(65536)),
        )
}
async fn usage(
    State(app): State<App>,
    Path(ws): Path<String>,
    q: Result<Query<UsageQuery>, QueryRejection>,
) -> Result<Json<UsageSummary>, ApiError> {
    let Query(q) = q.map_err(|_| invalid())?;
    let (root, hub) = workspace_root_and_terminals(&app, workspace_id(ws.clone())?).await?;
    let result = tokio::task::spawn_blocking(move || app.kernel.usage_summary(&ws, &root, &hub, q))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(result))
}
#[derive(Serialize, JsonSchema)]
pub(crate) struct Diagnostics {
    listen_address: String,
    memory_enabled: bool,
    memory_max_bytes: Option<usize>,
    startup_worktree_ttl_ms: u64,
    effective_worktree_ttl_ms: u64,
    logs_dir: PathBuf,
    log_filename_pattern: &'static str,
    log_level: &'static str,
    log_format: &'static str,
    log_retention: usize,
    crash_log: PathBuf,
    cli_crash_log: PathBuf,
    active_goals_count: usize,
    active_processes_count: usize,
}
async fn diagnostics(State(app): State<App>) -> Result<Json<Diagnostics>, ApiError> {
    let (log_level, log_format, log_retention) =
        log_settings().map_err(|_| ApiError::internal())?;
    let memory_max_bytes = app.personal.memory_limit();
    let logs_dir = app.personal.logs_dir();
    let (active_goals_count, active_processes_count) =
        tokio::task::spawn_blocking(move || app.kernel.active_counts())
            .await
            .map_err(|_| ApiError::internal())?;
    Ok(Json(Diagnostics {
        listen_address: format!("127.0.0.1:{}", app.api_port),
        memory_enabled: memory_max_bytes.is_some(),
        memory_max_bytes,
        startup_worktree_ttl_ms: DEFAULT_WORKTREE_TTL_SECS * 1000,
        effective_worktree_ttl_ms: effective_ttl().as_millis() as u64,
        crash_log: logs_dir.join("crash.log"),
        cli_crash_log: logs_dir.join("cli-crash.log"),
        logs_dir,
        log_filename_pattern: "lockbayd.YYYY-MM-DD.log",
        log_level,
        log_format,
        log_retention,
        active_goals_count,
        active_processes_count,
    }))
}
async fn simulate(
    State(app): State<App>,
    body: Result<Json<SimulationRequest>, JsonRejection>,
) -> Result<Json<Simulation>, ApiError> {
    let Json(req) = body.map_err(|_| invalid())?;
    let (root, _) = workspace_root_and_terminals(&app, workspace_id(req.ws_id.clone())?).await?;
    let response = tokio::task::spawn_blocking(move || req.evaluate(&root))
        .await
        .map_err(|_| ApiError::internal())??;
    Ok(Json(response))
}
fn defaults_error(e: UiDefaultsError) -> ApiError {
    match e {
        UiDefaultsError::Invalid => invalid(),
        UiDefaultsError::Conflict => {
            ApiError::new(StatusCode::CONFLICT, "Defaults changed; reload and retry")
        }
        UiDefaultsError::Io(_) => ApiError::internal(),
    }
}
async fn defaults(State(app): State<App>) -> Result<Json<UiDefaults>, ApiError> {
    tokio::task::spawn_blocking(move || app.personal.ui_defaults())
        .await
        .map_err(|_| ApiError::internal())?
        .map(Json)
        .map_err(defaults_error)
}
async fn update(
    State(app): State<App>,
    body: Result<Json<DefaultsPatch>, JsonRejection>,
) -> Result<Json<UiDefaults>, ApiError> {
    let Json(patch) = body.map_err(|_| invalid())?;
    let roots = app
        .access(|r| {
            let mut roots = BTreeMap::new();
            for item in r.snapshot().workspaces {
                let id = item.meta.workspace_id;
                let scope = r.scope(workspace_id(id.clone())?)?;
                roots.insert(id, scope.root().to_owned());
            }
            Ok(roots)
        })
        .await?;
    tokio::task::spawn_blocking(move || app.personal.patch_defaults(patch, &roots))
        .await
        .map_err(|_| ApiError::internal())?
        .map(Json)
        .map_err(defaults_error)
}
