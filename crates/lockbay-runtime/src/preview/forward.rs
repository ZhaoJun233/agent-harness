use super::{Proxy, headers};
use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::TryStreamExt;
use http_body_util::BodyExt;
use std::{io, sync::Arc, time::Duration};
pub(super) const LIMIT: usize = 32 * 1024 * 1024;
fn bad() -> Response {
    (StatusCode::BAD_GATEWAY, "Upstream preview error").into_response()
}
pub(super) async fn http(p: Arc<Proxy>, req: Request, path: String, via: bool) -> Response {
    let method = req.method().clone();
    if method == Method::CONNECT {
        return (StatusCode::FORBIDDEN, "Unsupported method").into_response();
    }
    let headers = headers::upstream(req.headers(), &p, false);
    let Ok(Ok(bytes)) =
        tokio::time::timeout(Duration::from_secs(30), to_bytes(req.into_body(), LIMIT)).await
    else {
        return (StatusCode::PAYLOAD_TOO_LARGE, "Request body exceeds limit").into_response();
    };
    let Ok(mut request) = Request::builder()
        .method(&method)
        .uri(format!("http://{}{path}", p.target.address))
        .body(Body::from(bytes))
    else {
        return bad();
    };
    *request.headers_mut() = headers;
    let Ok(Ok(response)) =
        tokio::time::timeout(Duration::from_secs(30), p.client.request(request)).await
    else {
        return bad();
    };
    let (meta, body) = response.into_parts();
    let hdr = &meta.headers;
    if headers::text(hdr, "content-length")
        .and_then(|s| s.parse::<u64>().ok())
        .is_some_and(|n| n > LIMIT as u64)
    {
        return (StatusCode::BAD_GATEWAY, "Upstream exceeds limit").into_response();
    }
    let empty = method == Method::HEAD
        || matches!(
            meta.status,
            StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED
        );
    let ct = headers::text(hdr, "content-type").unwrap_or_default();
    let html = !empty
        && meta.status.is_success()
        && ct
            .split(';')
            .next()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("text/html"));
    let Some(headers) = headers::response(hdr, &p, html, via) else {
        return (StatusCode::FORBIDDEN, "External redirect blocked").into_response();
    };
    let body = if empty {
        Body::empty()
    } else if html {
        let Ok(bytes) = to_bytes(Body::new(body), LIMIT).await else {
            return bad();
        };
        let ct = ct.to_owned();
        let coding = headers::text(hdr, "content-encoding")
            .unwrap_or_default()
            .to_owned();
        match tokio::task::spawn_blocking(move || p.bridge.inject(&bytes, &ct, &coding)).await {
            Ok(Ok(bytes)) => Body::from(bytes),
            _ => return bad(),
        }
    } else {
        let mut remaining = LIMIT;
        Body::from_stream(body.into_data_stream().map_err(io::Error::other).and_then(
            move |chunk| {
                let ok = remaining.checked_sub(chunk.len());
                remaining = ok.unwrap_or_default();
                std::future::ready(
                    ok.map(|_| chunk)
                        .ok_or_else(|| io::Error::other("Upstream exceeds limit")),
                )
            },
        ))
    };
    let mut response = Response::new(body);
    *response.status_mut() = meta.status;
    *response.headers_mut() = headers;
    response
}
