use crate::{
    api::App,
    security::{self, ApiError},
};
use axum::{
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use lockbay_runtime::Snapshot;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::sync::broadcast;

#[derive(Deserialize)]
pub(super) struct Owner {
    pub(super) parent_pid: Option<String>,
    pub(super) ticket: Option<String>,
}

/// 统一校验 WebSocket 握手：先校验受信任 Origin 与 parent_pid，再校验并单次消费短时票据。
pub(super) fn verify_ws(headers: &HeaderMap, owner: &Owner, app: &App) -> Result<(), ApiError> {
    let origin_ok = headers
        .get(header::ORIGIN)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|s| security::allowed_origins(app.allow_dev_origin).contains(&s));
    let pid_ok = security::pid_matches(owner.parent_pid.as_deref(), app.parent_pid) == Ok(true);
    if !origin_ok || !pid_ok || *app.stopping.borrow() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "WebSocket policy violation",
        ));
    }
    if !app.auth.consume_ws_ticket(owner.ticket.as_deref()) {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "Missing or invalid WebSocket ticket",
        ));
    }
    Ok(())
}

pub(super) async fn upgrade(
    State(app): State<App>,
    headers: HeaderMap,
    Query(q): Query<Owner>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    verify_ws(&headers, &q, &app)?;
    let rx = app.events.subscribe();
    let done = app.stopping.subscribe();
    Ok(ws.on_upgrade(move |socket| stream(socket, rx, done)))
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Event {
    ApprovalRequired {
        workspace_id: String,
        payload: lockbay_runtime::manual::Approval,
    },
    ApprovalResolved {
        workspace_id: String,
        payload: lockbay_runtime::manual::Approval,
    },
    TaskUpdated {
        workspace_id: String,
        payload: serde_json::Value,
    },
    TaskDeleted {
        workspace_id: String,
        payload: lockbay_runtime::tasks::TaskDeletedPayload,
    },
    WorkspaceChanged {
        workspace_id: String,
        payload: lockbay_runtime::WorkspaceInfo,
    },
    WorkspacesChanged {
        payload: Snapshot,
    },
    AgentStatus {
        workspace_id: String,
        payload: lockbay_runtime::AgentSlot,
    },
    GoalUpdated {
        workspace_id: String,
        payload: lockbay_runtime::kernel::GoalView,
    },
    ProcessUpdated {
        workspace_id: String,
        payload: lockbay_runtime::kernel::ProcessView,
    },
    ProcessReaped {
        workspace_id: String,
        payload: lockbay_runtime::kernel::ProcessView,
    },
    ProcessAskRequired {
        workspace_id: String,
        payload: lockbay_runtime::kernel::ProcessAskView,
    },
    ReviewCompleted {
        workspace_id: String,
        payload: lockbay_runtime::kernel::VerdictView,
    },
}

async fn stream(
    mut socket: WebSocket,
    mut events: broadcast::Receiver<Event>,
    mut done: tokio::sync::watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            _ = async { let _ = done.wait_for(|v| *v).await; } => break,
            update = events.recv() => {
                let payload = match update { Ok(payload) => payload, Err(broadcast::error::RecvError::Lagged(_)) => continue, Err(_) => break };
                let Ok(text) = serde_json::to_string(&payload) else { break };
                if !matches!(tokio::time::timeout(Duration::from_secs(5), socket.send(Message::Text(text.into()))).await, Ok(Ok(()))) { break; }
            }
            message = socket.recv() => match message {
                Some(Ok(Message::Binary(_))) => { let _ = socket.send(Message::Close(Some(CloseFrame { code: 1003, reason: "Text frames only".into() }))).await; break; }
                None | Some(Err(_) | Ok(Message::Close(_))) => break,
                _ => (),
            }
        }
    }
}
