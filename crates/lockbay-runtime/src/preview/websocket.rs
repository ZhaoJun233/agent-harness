use super::{Proxy, forward::LIMIT, headers};
use axum::{
    extract::ws::{Message as Down, WebSocketUpgrade},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use std::{sync::Arc, time::Duration};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message as Up, client::IntoClientRequest, protocol::WebSocketConfig},
};

pub(super) async fn upgrade(
    upgrade: WebSocketUpgrade,
    h: HeaderMap,
    p: Arc<Proxy>,
    path: String,
) -> Response {
    let fail = || (StatusCode::BAD_GATEWAY, "Upstream WS error").into_response();
    let Ok(mut req) = format!("ws://{}{path}", p.target.address).into_client_request() else {
        return fail();
    };
    for (k, v) in &headers::upstream(&h, &p, true) {
        req.headers_mut().append(k, v.clone());
    }
    if let Ok(host) = p.target.authority.parse() {
        req.headers_mut().insert("host", host);
    }
    if let Some(v) = h.get("sec-websocket-protocol") {
        req.headers_mut()
            .insert("sec-websocket-protocol", v.clone());
    }
    let cfg = WebSocketConfig::default()
        .max_message_size(Some(LIMIT))
        .max_frame_size(Some(LIMIT));
    let Ok(Ok((mut upstream, reply))) = tokio::time::timeout(
        Duration::from_secs(10),
        connect_async_with_config(req, Some(cfg), false),
    )
    .await
    else {
        return fail();
    };
    let mut upgrade = upgrade.max_message_size(LIMIT).max_frame_size(LIMIT);
    if let Some(proto) = headers::text(reply.headers(), "sec-websocket-protocol") {
        upgrade = upgrade.protocols([proto.to_owned()]);
    }
    // Track before returning 101 so deleting a session cannot miss an in-flight upgrade.
    let tracked = p.sockets.token();
    let stop = p.stop.clone();
    upgrade.on_upgrade(move |mut down| async move {
        let _guard = tracked;
        let pump = async {
            loop {
                tokio::select! {
                    packet = down.recv() => {
                        let Some(Ok(msg)) = packet else { break };
                        let msg = match msg {
                            Down::Text(s) => Up::Text(s.to_string().into()),
                            Down::Binary(b) => Up::Binary(b),
                            Down::Close(_) => break,
                            _ => continue,
                        };
                        if upstream.send(msg).await.is_err() { break; }
                    }
                    packet = upstream.next() => {
                        let Some(Ok(msg)) = packet else { break };
                        let msg = match msg {
                            Up::Text(s) => Down::Text(s.to_string().into()),
                            Up::Binary(b) => Down::Binary(b),
                            Up::Close(_) => break,
                            _ => continue,
                        };
                        if down.send(msg).await.is_err() { break; }
                    }
                }
            }
        };
        tokio::select! { _ = stop.cancelled() => (), _ = pump => () }
        let _ =
            tokio::time::timeout(Duration::from_millis(250), down.send(Down::Close(None))).await;
    })
}
