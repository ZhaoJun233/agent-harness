use crate::auth::AuthState;
use axum::{
    Json,
    extract::Request,
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use lockbay_runtime::RegistryError;
use serde::Serialize;
use tower_http::cors::CorsLayer;

pub(super) const TAURI_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

pub(super) const ORIGINS: [&str; 5] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://127.0.0.1:5173",
    "http://localhost:5173",
];

pub(super) fn allowed_origins(allow_dev_origin: bool) -> &'static [&'static str] {
    if allow_dev_origin {
        &ORIGINS
    } else {
        &TAURI_ORIGINS
    }
}

#[derive(Serialize)]
struct ErrorBody {
    code: &'static str,
    message: String,
}

pub(super) struct ApiError(StatusCode, ErrorBody);

impl ApiError {
    pub(super) fn new(status: StatusCode, message: impl Into<String>) -> Self {
        let code = match status {
            StatusCode::UNAUTHORIZED => "UNAUTHORIZED",
            StatusCode::FORBIDDEN => "FORBIDDEN",
            StatusCode::NOT_FOUND => "NOT_FOUND",
            StatusCode::CONFLICT => "CONFLICT",
            StatusCode::SERVICE_UNAVAILABLE => "SERVICE_UNAVAILABLE",
            StatusCode::INTERNAL_SERVER_ERROR => "INTERNAL_ERROR",
            _ => "VALIDATION_ERROR",
        };
        Self(
            status,
            ErrorBody {
                code,
                message: message.into(),
            },
        )
    }

    pub(super) fn internal() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
    }

    pub(super) fn closing() -> Self {
        Self::new(StatusCode::CONFLICT, "Workspace session is closing")
    }
}

pub(super) async fn not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "Not Found")
}

pub(super) async fn method_not_allowed() -> ApiError {
    ApiError::new(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed")
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(self.1)).into_response()
    }
}

impl From<RegistryError> for ApiError {
    fn from(err: RegistryError) -> Self {
        let status = match err {
            RegistryError::MissingDirectory(_) | RegistryError::MissingWorkspace(_) => {
                StatusCode::NOT_FOUND
            }
            RegistryError::Capacity | RegistryError::Busy(_) | RegistryError::Active => {
                StatusCode::CONFLICT
            }
            RegistryError::Unc(_) => StatusCode::BAD_REQUEST,
            _ => return Self::internal(),
        };
        Self::new(status, err.to_string())
    }
}

impl From<lockbay_runtime::ArtifactError> for ApiError {
    fn from(e: lockbay_runtime::ArtifactError) -> Self {
        use lockbay_runtime::ArtifactError as E;
        let status = match &e {
            E::Invalid(_) => StatusCode::BAD_REQUEST,
            E::Forbidden(_) => StatusCode::FORBIDDEN,
            E::Missing(_) => StatusCode::NOT_FOUND,
            E::Conflict(_) | E::Cancelled => StatusCode::CONFLICT,
            E::Git(_) => {
                return Self(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    ErrorBody {
                        code: "GIT_ERROR",
                        message: e.to_string(),
                    },
                );
            }
            E::Io(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                StatusCode::FORBIDDEN
            }
            E::Io(_) => return Self::internal(),
        };
        Self::new(status, e.to_string())
    }
}

pub(super) fn pid_matches(raw: Option<&str>, actual: Option<u32>) -> Result<bool, ()> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(true),
        Some(text) => text
            .parse::<u64>()
            .ok()
            .filter(|&n| n > 0)
            .map(|n| actual.map(u64::from) == Some(n))
            .ok_or(()),
    }
}

/// 优先读取 X-Lockbay-Client，兼容过渡期旧头 X-Harness-Client。
pub(super) fn client_header(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-lockbay-client")
        .or_else(|| headers.get("x-harness-client"))
        .and_then(|h| h.to_str().ok())
}

pub(super) fn bearer(headers: &HeaderMap, auth: &AuthState) -> Result<(), ApiError> {
    if auth.verify_bearer(headers) {
        return Ok(());
    }
    Err(ApiError::new(
        StatusCode::UNAUTHORIZED,
        "Missing or invalid Authorization Bearer token",
    ))
}

pub(super) fn desktop(
    headers: &HeaderMap,
    actual: Option<u32>,
    auth: &AuthState,
) -> Result<(), ApiError> {
    bearer(headers, auth)?;
    if client_header(headers) != Some("desktop-ui") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "Missing or invalid X-Lockbay-Client header",
        ));
    }
    let raw = headers
        .get("x-lockbay-parent-pid")
        .or_else(|| headers.get("x-harness-parent-pid"))
        .map(|h| h.to_str().unwrap_or("invalid"));
    match pid_matches(raw, actual) {
        Ok(true) => Ok(()),
        Ok(false) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "Backend instance belongs to a different desktop window",
        )),
        Err(()) => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid X-Lockbay-Parent-Pid header",
        )),
    }
}

pub(super) async fn local_host(req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.parse::<axum::http::uri::Authority>().ok());
    if !host.is_some_and(|a| a.host() == "127.0.0.1" || a.host().eq_ignore_ascii_case("localhost"))
    {
        return ApiError::new(StatusCode::FORBIDDEN, "Untrusted Host").into_response();
    }
    next.run(req).await
}

pub(super) fn cors(allow_dev_origin: bool) -> CorsLayer {
    let origins: Vec<HeaderValue> = allowed_origins(allow_dev_origin)
        .iter()
        .map(|o| HeaderValue::from_static(o))
        .collect();
    CorsLayer::new()
        .allow_origin(origins)
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::DELETE,
            Method::PATCH,
            Method::HEAD,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::HeaderName::from_static("x-lockbay-client"),
            header::HeaderName::from_static("x-lockbay-parent-pid"),
            header::HeaderName::from_static("x-harness-client"),
            header::HeaderName::from_static("x-harness-parent-pid"),
        ])
}

#[cfg(test)]
mod tests {
    use super::ApiError;
    use axum::http::StatusCode;
    use lockbay_runtime::ArtifactError;

    #[test]
    fn cancelled_maps_to_conflict_contract() {
        let err = ApiError::from(ArtifactError::Cancelled);
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert_eq!(err.1.code, "CONFLICT");
        assert_eq!(err.1.message, "Cancelled");
    }
}
