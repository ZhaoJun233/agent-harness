use super::{
    scalars::{Checked, boolean, bounds, integer, number, text},
    wire::NoteRequest,
};
use crate::artifacts::{ArtifactError, Result};
use serde_json::{Map, Value};

const OBJECT: &str = "Input should be a valid dictionary or object to extract fields from";
type Fields = Map<String, Value>;

#[derive(Default)]
struct Decoder(Vec<String>);

impl Decoder {
    fn error(&mut self, path: &str, detail: &str) {
        self.0.push(format!("{path}: {detail}"));
    }

    fn read(
        &mut self,
        fields: &mut Fields,
        path: &str,
        required: bool,
        parse: impl FnOnce(&Value) -> Checked<Value>,
    ) {
        let key = path.rsplit('.').next().unwrap_or(path);
        if let Some(v) = fields.get_mut(key) {
            match parse(v) {
                Ok(new) => *v = new,
                Err(detail) => self.error(path, &detail),
            }
        } else if required {
            self.error(path, "Field required");
        }
    }

    fn object<'a>(
        &mut self,
        fields: &'a mut Fields,
        key: &str,
        required: bool,
    ) -> Option<&'a mut Fields> {
        let path = format!("body.{key}");
        let Some(v) = fields.get_mut(key) else {
            if required {
                self.error(&path, "Field required");
            }
            return None;
        };
        if !required && v.is_null() {
            return None;
        }
        if !v.is_object() {
            self.error(&path, OBJECT);
        }
        v.as_object_mut()
    }

    fn styles(&mut self, fields: &mut Fields) {
        let Some(value) = fields.get("computed_styles") else {
            return;
        };
        let path = "body.computed_styles";
        let Some(map) = value.as_object() else {
            self.error(path, "Input should be a valid dictionary");
            return;
        };
        let before = self.0.len();
        for (k, v) in map {
            if !v.is_string() {
                self.error(&format!("{path}.{k}"), "Input should be a valid string");
            }
        }
        if before != self.0.len() {
            return;
        }
        if map.len() > 40 {
            self.error(path, "Value error, computed_styles exceeds 40 entries");
            return;
        }
        for (k, v) in map {
            if k.chars().count() > 64 {
                self.error(path, "Value error, computed_styles key exceeds 64 chars");
                break;
            }
            if v.as_str().is_some_and(|s| s.chars().count() > 512) {
                self.error(path, "Value error, computed_styles value exceeds 512 chars");
                break;
            }
        }
    }

    fn logs(&mut self, fields: &Fields) {
        let Some(value) = fields.get("console_errors") else {
            return;
        };
        let path = "body.console_errors";
        let Some(items) = value.as_array() else {
            self.error(path, "Input should be a valid tuple");
            return;
        };
        if items.len() > 20 {
            self.error(
                path,
                &format!(
                    "Tuple should have at most 20 items after validation, not {}",
                    items.len()
                ),
            );
            return;
        }
        for (i, v) in items.iter().enumerate() {
            if let Err(e) = text(v, 1024, false) {
                self.error(&format!("{path}.{i}"), &e);
            }
        }
    }

    fn note(&mut self, fields: &mut Fields) {
        self.read(fields, "body.page_url", false, |v| {
            let raw = text(v, 2048, false)?;
            let s = raw.trim();
            if !s.is_empty() {
                if super::super::target::invalid_chars(s) {
                    return Err(
                        "Value error, page_url must not contain whitespace or control characters"
                            .into(),
                    );
                }
                if !s.split_once("://").is_some_and(|(scheme, rest)| {
                    matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
                        && !rest.split(['/', '?', '#']).next().unwrap_or("").is_empty()
                }) {
                    return Err(
                        "Value error, page_url must be a valid http:// or https:// URL".into(),
                    );
                }
            }
            Ok(s.into())
        });
        if let Some(view) = self.object(fields, "viewport", true) {
            for key in ["width", "height"] {
                self.read(view, &format!("body.viewport.{key}"), true, |v| {
                    Ok(bounds(integer(v)?, 0, 16384)?.into())
                });
            }
        }
        self.read(fields, "body.selector", true, |v| {
            Ok(text(v, 2048, true)?.into())
        });
        self.read(fields, "body.outer_html", false, |v| {
            Ok(text(v, 8192, false)?.into())
        });
        self.styles(fields);
        if let Some(rect) = self.object(fields, "bounding_rect", true) {
            for (k, min) in [
                ("x", -100000.),
                ("y", -100000.),
                ("width", 0.),
                ("height", 0.),
            ] {
                self.read(rect, &format!("body.bounding_rect.{k}"), true, |v| {
                    Ok(bounds(number(v)?, min, 100000.)?.into())
                });
            }
        }
        self.read(fields, "body.text_summary", false, |v| {
            Ok(text(v, 2000, false)?.into())
        });
        if let Some(h) = self.object(fields, "source_hint", false) {
            self.read(h, "body.source_hint.file_name", true, |v| {
                Ok(text(v, 1024, false)?.into())
            });
            for k in ["line_number", "column_number"] {
                self.read(h, &format!("body.source_hint.{k}"), false, |v| {
                    if v.is_null() {
                        Ok(Value::Null)
                    } else {
                        Ok(integer(v)?.into())
                    }
                });
            }
            self.read(h, "body.source_hint.component_name", false, |v| {
                if v.is_null() {
                    Ok(Value::Null)
                } else {
                    Ok(text(v, 256, false)?.into())
                }
            });
        }
        self.logs(fields);
        self.read(fields, "body.user_note", true, |v| {
            Ok(text(v, 8000, true)?.into())
        });
        self.read(fields, "body.session_id", false, |v| {
            if v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty()) {
                return Ok(Value::Null);
            }
            let s = v.as_str().ok_or("Input should be a valid string")?;
            s.parse::<lockbay_core::SafeId>()
                .map_err(|e| e.to_string())?;
            Ok(s.into())
        });
        for k in ["include_screenshot", "include_cdp_logs"] {
            self.read(fields, &format!("body.{k}"), false, |v| {
                Ok(boolean(v)?.into())
            });
        }
        for k in ["scroll_x", "scroll_y"] {
            self.read(fields, &format!("body.{k}"), false, |v| {
                Ok(bounds(integer(v)?, 0, 1_000_000)?.into())
            });
        }
    }
}

impl NoteRequest {
    pub fn from_body(mut value: Value) -> Result<Self> {
        let mut decoder = Decoder::default();
        if let Some(fields) = value.as_object_mut() {
            decoder.note(fields);
        } else {
            decoder.error(
                "body",
                if value.is_null() {
                    "Field required"
                } else {
                    OBJECT
                },
            );
        }
        if !decoder.0.is_empty() {
            return Err(ArtifactError::Invalid(
                decoder.0.join("; ").chars().take(300).collect(),
            ));
        }
        serde_json::from_value(value)
            .map_err(|_| ArtifactError::Invalid("body: Invalid request payload".into()))
    }
}
