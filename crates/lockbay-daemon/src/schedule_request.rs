use crate::security::ApiError;
use axum::http::StatusCode;
use lockbay_core::SafeId;
use lockbay_runtime::manual::ScheduleConfig;
use serde_json::Value;

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, msg)
}

fn agents(value: &Value, errors: &mut Vec<String>) -> Vec<String> {
    let Some(items) = value.as_array() else {
        errors.push("body.agent_ids: Input should be a valid tuple".into());
        return vec![];
    };
    let mut valid = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let result = item
            .as_str()
            .ok_or_else(|| "Input should be a valid string".to_owned())
            .and_then(|s| s.parse::<SafeId>().map_err(|e| e.to_string()));
        match result {
            Ok(id) => valid.push(id.to_string()),
            Err(e) => errors.push(format!("body.agent_ids.{i}: {e}")),
        }
    }
    match valid.len() {
        0 => errors.push(
            "body.agent_ids: Tuple should have at least 1 item after validation, not 0".into(),
        ),
        n if n > 4 => errors.push(format!(
            "body.agent_ids: Tuple should have at most 4 items after validation, not {}",
            items.len()
        )),
        _ => (),
    }
    valid
}

fn boolean(v: &Value) -> Result<bool, &'static str> {
    const INVALID: &str = "Input should be a valid boolean";
    const AMBIGUOUS: &str = "Input should be a valid boolean, unable to interpret input";
    match v {
        Value::Bool(v) => Ok(*v),
        Value::String(s) => match s.to_ascii_lowercase().as_str() {
            "1" | "yes" | "y" | "on" | "true" | "t" => Ok(true),
            "0" | "no" | "n" | "off" | "false" | "f" => Ok(false),
            _ => Err(AMBIGUOUS),
        },
        Value::Number(n) => match n.as_f64() {
            Some(1.) => Ok(true),
            Some(0.) => Ok(false),
            Some(n) if n.fract() == 0. => Err(AMBIGUOUS),
            _ => Err(INVALID),
        },
        _ => Err(INVALID),
    }
}

fn timeout(v: &Value) -> Result<f64, &'static str> {
    let t = match v {
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) => s
            .trim()
            .parse()
            .map_err(|_| "Input should be a valid number, unable to parse string as a number")?,
        _ => v.as_f64().ok_or("Input should be a valid number")?,
    };
    if !t.is_finite() {
        Err("Input should be a finite number")
    } else if t <= 0. {
        Err("Input should be greater than 0")
    } else if t > 86400. {
        Err("Input should be less than or equal to 86400")
    } else {
        Ok(t)
    }
}

pub(super) fn decode(body: &[u8]) -> Result<ScheduleConfig, ApiError> {
    let mut config = ScheduleConfig::default();
    if body.is_empty() {
        return Ok(config);
    }
    let raw: Value = serde_json::from_slice(body).map_err(|e| {
        let line_start: usize = body
            .split_inclusive(|b| *b == b'\n')
            .take(e.line().saturating_sub(1))
            .map(<[u8]>::len)
            .sum();
        let offset =
            (line_start + e.column().saturating_sub(usize::from(!e.is_eof()))).min(body.len());
        bad(format!(
            "body.{}: JSON decode error",
            String::from_utf8_lossy(&body[..offset]).chars().count()
        ))
    })?;
    if raw.is_null() {
        return Ok(config);
    }
    let m = raw.as_object().ok_or_else(|| {
        bad("body: Input should be a valid dictionary or object to extract fields from")
    })?;
    let mut errors = Vec::new();
    if let Some(v) = m.get("agent_ids") {
        config.agent_ids = agents(v, &mut errors);
    }
    if let Some(v) = m.get("preset_id") {
        match serde_json::from_value(v.clone()) {
            Ok(p) => config.preset_id = p,
            Err(_) => errors.push(
                "body.preset_id: Input should be 'claude', 'codex', 'gemini', 'shell' or 'custom'"
                    .into(),
            ),
        }
    }
    if let Some(v) = m.get("custom_cmd").filter(|v| !v.is_null()) {
        match v.as_str() {
            Some(s) => config.custom_cmd = Some(s.into()),
            None => errors.push("body.custom_cmd: Input should be a valid string".into()),
        }
    }
    if let Some(v) = m.get("auto_fix") {
        match boolean(v) {
            Ok(b) => config.auto_fix = b,
            Err(e) => errors.push(format!("body.auto_fix: {e}")),
        }
    }
    for (name, target) in [
        ("task_timeout_sec", &mut config.task_timeout_sec),
        ("verify_timeout_sec", &mut config.verify_timeout_sec),
    ] {
        if let Some(v) = m.get(name) {
            match timeout(v) {
                Ok(t) => *target = t,
                Err(e) => errors.push(format!("body.{name}: {e}")),
            }
        }
    }
    if errors.is_empty() {
        Ok(config)
    } else {
        Err(bad(errors.join("; ").chars().take(300).collect::<String>()))
    }
}
