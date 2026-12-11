use crate::{
    api::App,
    events::{self, Owner},
    security::ApiError,
};
use axum::{
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, StatusCode},
    response::Response,
};
use lockbay_core::SafeId;
use lockbay_runtime::manual::{Subscription, TerminalAction, Terminals};
use serde::Deserialize;
use tokio::{
    sync::broadcast::error::RecvError,
    time::{Duration, timeout},
};

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(super) enum Frame {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
}
pub(super) async fn upgrade(
    State(app): State<App>,
    Path((ws, aid)): Path<(String, String)>,
    Query(owner): Query<Owner>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let denied = || ApiError::new(StatusCode::FORBIDDEN, "WebSocket policy violation");
    if !events::trusted(&headers, &owner, &app) || *app.stopping.borrow() {
        return Err(denied());
    }
    let (ws, id) = (
        ws.parse::<SafeId>().map_err(|_| denied())?,
        aid.parse::<SafeId>().map_err(|_| denied())?,
    );
    let streams = app
        .access(move |r| Ok(r.scope(ws)?.terminals()))
        .await
        .map_err(|_| denied())?;
    let sub = streams.subscribe(&id).map_err(|_| denied())?;
    Ok(upgrade
        .max_message_size(1024 * 1024)
        .on_upgrade(move |s| run(s, streams, id, sub)))
}
async fn send(s: &mut WebSocket, msg: Message) -> bool {
    matches!(
        timeout(Duration::from_secs(5), s.send(msg)).await,
        Ok(Ok(()))
    )
}
fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}
fn input(hub: &Terminals, id: &SafeId, msg: &str) -> bool {
    match serde_json::from_str::<Frame>(msg) {
        Ok(Frame::Input { data }) => hub.interact(id, TerminalAction::Input(&data)).is_ok(),
        Ok(Frame::Resize { cols, rows }) => hub
            .interact(id, TerminalAction::Resize { cols, rows })
            .is_ok(),
        Err(_) => true,
    }
}
async fn run(mut s: WebSocket, hub: Terminals, id: SafeId, mut sub: Subscription) {
    if !sub.snapshot.is_empty()
        && !send(
            &mut s,
            Message::Text(std::mem::take(&mut sub.snapshot).into()),
        )
        .await
    {
        return;
    }
    loop {
        let message = tokio::select! {
            _ = async { let _ = sub.closed.wait_for(|v| *v).await; } => close(1000, "Workspace closed"),
            chunk = sub.output.recv() => match chunk {
                Ok(text) => Message::Text(text.into()),
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            },
            msg = s.recv() => match msg {
                Some(Ok(Message::Text(text))) => {
                    let (hub, id) = (hub.clone(), id.clone());
                    // Path classification may touch the filesystem; do not block Tokio's IO threads.
                    if tokio::task::spawn_blocking(move || input(&hub, &id, &text)).await.unwrap_or(false) { continue; }
                    close(1013, "Terminal busy")
                }
                Some(Ok(Message::Binary(_))) => close(1003, "Text frames only"),
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                _ => continue,
            },
        };
        let closing = matches!(message, Message::Close(_));
        if !send(&mut s, message).await || closing {
            break;
        }
    }
}
