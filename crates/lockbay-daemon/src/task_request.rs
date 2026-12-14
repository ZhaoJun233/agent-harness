use crate::security::ApiError;
use axum::http::StatusCode;
use lockbay_core::{SafeId, is_valid_design_note, is_valid_design_screenshot};
use lockbay_runtime::tasks::{CreateTask, DesignAssets, RetryTask, VerifyCmdPatch};
use serde_json::{Map, Value};

const MAX_TITLE_LEN: usize = 200;
const MAX_PROMPT_LEN: usize = 100_000;
const MAX_CMD_LEN: usize = 32_768;
const MAX_DEPENDS_LEN: usize = 32;

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, msg)
}

pub(super) fn non_blank_str(
    m: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<String, ApiError> {
    let v = m
        .get(key)
        .ok_or_else(|| bad(format!("body.{key}: Field required")))?;
    let s = v
        .as_str()
        .ok_or_else(|| bad(format!("body.{key}: Input should be a valid string")))?;
    if s.is_empty() {
        return Err(bad(format!(
            "body.{key}: String should have at least 1 character"
        )));
    }
    if s.trim().is_empty() {
        return Err(bad(format!(
            "body.{key}: Value error, Value must not be empty or whitespace-only"
        )));
    }
    if s.chars().count() > max {
        return Err(bad(format!(
            "body.{key}: String should have at most {max} characters"
        )));
    }
    Ok(s.to_owned())
}

fn opt_str(m: &Map<String, Value>, key: &str, max: usize) -> Result<Option<String>, ApiError> {
    let Some(v) = m.get(key) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    let s = v
        .as_str()
        .ok_or_else(|| bad(format!("body.{key}: Input should be a valid string")))?;
    if s.chars().count() > max {
        return Err(bad(format!(
            "body.{key}: String should have at most {max} characters"
        )));
    }
    Ok(Some(s.to_owned()))
}

fn decode_design_assets(v: Option<&Value>) -> Result<Option<DesignAssets>, ApiError> {
    let Some(v) = v else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    let obj = v.as_object().ok_or_else(|| {
        bad("body.design_assets: Input should be a valid dictionary or object to extract fields from")
    })?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "note" | "screenshot") {
            return Err(bad(format!(
                "body.design_assets.{key}: Extra inputs are not permitted"
            )));
        }
    }
    let note = obj
        .get("note")
        .ok_or_else(|| bad("body.design_assets.note: Field required"))?
        .as_str()
        .ok_or_else(|| bad("body.design_assets.note: Input should be a valid string"))?;
    if !is_valid_design_note(note) {
        return Err(bad(
            r"body.design_assets.note: String should match pattern '^\.(?:lockbay|harness)/design-notes/dn-[0-9a-f]{12}\.md$'",
        ));
    }
    let screenshot = match obj.get("screenshot") {
        None | Some(Value::Null) => None,
        Some(raw) => {
            let s = raw.as_str().ok_or_else(|| {
                bad("body.design_assets.screenshot: Input should be a valid string")
            })?;
            if !is_valid_design_screenshot(s) {
                return Err(bad(
                    "body.design_assets.screenshot: String should match pattern",
                ));
            }
            Some(s.to_owned())
        }
    };
    Ok(Some(DesignAssets {
        note: note.to_owned(),
        screenshot,
    }))
}

fn decode_depends_on(v: Option<&Value>) -> Result<Vec<String>, ApiError> {
    let Some(v) = v else {
        return Ok(Vec::new());
    };
    let arr = v
        .as_array()
        .ok_or_else(|| bad("body.depends_on: Input should be a valid list"))?;
    if arr.len() > MAX_DEPENDS_LEN {
        return Err(bad(format!(
            "body.depends_on: List should have at most {MAX_DEPENDS_LEN} items"
        )));
    }
    let mut deps = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let s = item.as_str().ok_or_else(|| {
            bad(format!(
                "body.depends_on.{idx}: Input should be a valid string"
            ))
        })?;
        let parsed = s
            .parse::<SafeId>()
            .map_err(|e| bad(format!("body.depends_on.{idx}: {e}")))?;
        deps.push(parsed.to_string());
    }
    Ok(deps)
}

pub(super) fn decode_create(v: Value) -> Result<CreateTask, ApiError> {
    let m = v.as_object().ok_or_else(|| {
        bad("body: Input should be a valid dictionary or object to extract fields from")
    })?;
    if !m.contains_key("title") && !m.contains_key("prompt") {
        return Err(bad(
            "body.title: Field required; body.prompt: Field required",
        ));
    }
    Ok(CreateTask {
        title: non_blank_str(m, "title", MAX_TITLE_LEN)?,
        prompt: non_blank_str(m, "prompt", MAX_PROMPT_LEN)?,
        design_assets: decode_design_assets(m.get("design_assets"))?,
        verify_cmd: opt_str(m, "verify_cmd", MAX_CMD_LEN)?,
        depends_on: decode_depends_on(m.get("depends_on"))?,
    })
}

pub(super) fn decode_retry(body: &[u8]) -> Result<RetryTask, ApiError> {
    if body.is_empty() {
        return Ok(RetryTask {
            prompt: None,
            verify_cmd: VerifyCmdPatch::Keep,
        });
    }
    let v: Value =
        serde_json::from_slice(body).map_err(|_| bad("body: Invalid request payload"))?;
    if v.is_null() {
        return Ok(RetryTask {
            prompt: None,
            verify_cmd: VerifyCmdPatch::Keep,
        });
    }
    let m = v.as_object().ok_or_else(|| {
        bad("body: Input should be a valid dictionary or object to extract fields from")
    })?;
    let prompt = match m.get("prompt") {
        None | Some(Value::Null) => None,
        Some(_) => Some(non_blank_str(m, "prompt", MAX_PROMPT_LEN)?),
    };
    let verify_cmd = if m.contains_key("verify_cmd") {
        VerifyCmdPatch::Set(opt_str(m, "verify_cmd", MAX_CMD_LEN)?)
    } else {
        VerifyCmdPatch::Keep
    };
    Ok(RetryTask { prompt, verify_cmd })
}
