use super::{Proxy, forward, headers, websocket};
use axum::{
    Router,
    extract::{FromRequestParts, Request, State, WebSocketUpgrade},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use std::sync::{Arc, atomic::Ordering};
use tokio::{net::TcpListener, task::JoinSet};

pub(super) async fn serve(socket: TcpListener, p: Arc<Proxy>) {
    let router = Router::new().fallback(handle).with_state(p.clone());
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = p.stop.cancelled() => break,
            Some(_) = tasks.join_next() => (),
            conn = socket.accept(), if tasks.len() < 128 => {
                let Ok((stream, _)) = conn else { break };
                let service = TowerToHyperService::new(router.clone());
                tasks.spawn(async move {
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service).with_upgrades().await;
                });
            }
        }
    }
    drop(socket);
    tasks.shutdown().await;
}
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}
async fn handle(State(p): State<Arc<Proxy>>, req: Request) -> Response {
    let deny = |s| (StatusCode::FORBIDDEN, s).into_response();
    let (mut parts, body) = req.into_parts();
    let h = &parts.headers;
    if h.get_all("host").iter().count() != 1
        || headers::text(h, "host") != p.origin.strip_prefix("http://")
    {
        return deny("Invalid preview host header");
    }
    let raw = parts.uri.path();
    if parts.uri.authority().is_some() || raw.contains('\\') || !raw.starts_with('/') {
        return deny("Invalid request path");
    }
    let path = format!("/{}", raw.trim_start_matches('/'));
    let (token, query) = super::target::clean_query(parts.uri.query().unwrap_or(""));
    let is_ws = headers::text(h, "upgrade").is_some_and(|s| s.eq_ignore_ascii_case("websocket"));
    let origin = headers::text(h, "origin");
    if h.get_all("origin").iter().count() > 1
        || h.contains_key("origin") && origin != Some(&p.origin)
        || is_ws && origin != Some(&p.origin)
    {
        return deny("Forbidden");
    }
    let via = token.as_deref().is_some_and(|t| same(t, &p.auth));
    let cookie = h
        .get_all("cookie")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .filter_map(|s| s.trim().split_once('='))
        .any(|(k, v)| k == p.cookie && same(v, &p.auth));
    let referred = headers::text(h, "referer").is_some_and(|r| headers::for_origin(r, &p.origin));
    if token.is_some() && !via
        || !(via || cookie || p.active.load(Ordering::Acquire) && (referred || is_ws))
    {
        return deny("Preview auth required");
    }
    if via || cookie {
        p.active.store(true, Ordering::Release);
    }
    let path = if query.is_empty() {
        path
    } else {
        format!("{path}?{query}")
    };
    if is_ws {
        let Ok(upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &()).await else {
            return deny("Invalid WebSocket upgrade");
        };
        return websocket::upgrade(upgrade, parts.headers, p, path).await;
    }
    forward::http(p, Request::from_parts(parts, body), path, via).await
}
