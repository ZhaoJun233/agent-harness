use crate::security::ApiError;
use axum::http::StatusCode;
use lockbay_core::SafeId;
use serde_json::{Map, Value};

pub(super) struct Body {
    pub path: String,
    pub worktree: Option<SafeId>,
    pub content: String,
    pub etag: Option<String>,
    pub force: bool,
}
fn err(msg: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, msg)
}
fn string<'a>(
    m: &'a Map<String, Value>,
    key: &str,
    required: bool,
    max: usize,
) -> Result<Option<&'a str>, String> {
    let Some(v) = m.get(key) else {
        return if required {
            Err(format!("body.{key}: Field required"))
        } else {
            Ok(None)
        };
    };
    if !required && v.is_null() {
        return Ok(None);
    }
    let s = v
        .as_str()
        .ok_or_else(|| format!("body.{key}: Input should be a valid string"))?;
    if s.chars().count() > max {
        return Err(format!(
            "body.{key}: String should have at most {max} characters"
        ));
    }
    Ok(Some(s))
}
pub(super) fn decode(v: Value) -> Result<Body, ApiError> {
    let m = v.as_object().ok_or_else(|| {
        err("body: Input should be a valid dictionary or object to extract fields from")
    })?;
    let mut errors = Vec::new();
    let mut field = |k, r, limit| match string(m, k, r, limit) {
        Ok(v) => v,
        Err(e) => {
            errors.push(e);
            None
        }
    };
    let path = field("path", true, 4096);
    let wt = field("worktree_id", false, usize::MAX);
    let content = field("content", true, 1_048_576);
    let etag = field("expected_etag", false, 128);
    if let Some(path) = path
        && path.trim().is_empty()
    {
        errors.insert(
            0,
            if path.is_empty() {
                "body.path: String should have at least 1 character".into()
            } else {
                "body.path: Value error, Value must not be empty or whitespace-only".into()
            },
        );
    }
    let worktree = match wt.map(str::parse::<SafeId>).transpose() {
        Ok(v) => v,
        Err(e) => {
            errors.push(format!("body.worktree_id: {e}"));
            None
        }
    };
    let force = match m.get("force_overwrite") {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        Some(v) => match v.as_str().map(str::to_ascii_lowercase).as_deref() {
            Some("true" | "yes" | "on" | "1" | "t" | "y") => true,
            Some("false" | "no" | "off" | "0" | "f" | "n") => false,
            _ if v.as_i64() == Some(1) => true,
            _ if v.as_i64() == Some(0) => false,
            _ => {
                errors.push("body.force_overwrite: Input should be a valid boolean".into());
                false
            }
        },
    };
    if !errors.is_empty() {
        return Err(err(errors.join("; ").chars().take(300).collect::<String>()));
    }
    Ok(Body {
        path: path.unwrap_or_default().into(),
        worktree,
        content: content.unwrap_or_default().into(),
        etag: etag.map(String::from),
        force,
    })
}
