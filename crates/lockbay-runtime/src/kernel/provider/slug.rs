use crate::artifacts::{ArtifactError as E, Result};

pub(crate) const ALLOWED_EFFORTS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];

/// Provider CLI 模型 slug 严格校验：拒绝前导选项、NUL、空白和 shell 元字符。
pub(crate) fn validate_model_slug(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.len() > 128 || trimmed.len() > 128 {
        return Err(E::Invalid(
            "model_name must be a non-empty model slug up to 128 bytes".into(),
        ));
    }
    let first = trimmed.as_bytes()[0];
    if !first.is_ascii_alphanumeric() {
        return Err(E::Invalid(format!(
            "model_name must start with an alphanumeric character: '{trimmed}'"
        )));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':' | b'/' | b'@'))
    {
        return Err(E::Invalid(
            "model_name contains unsafe or non-slug characters".into(),
        ));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_effort(raw: &str) -> Result<String> {
    let norm = raw.trim().to_ascii_lowercase();
    if !ALLOWED_EFFORTS.contains(&norm.as_str()) {
        return Err(E::Invalid(format!(
            "Unsupported reasoning_effort '{raw}'; expected one of minimal/low/medium/high/xhigh/max"
        )));
    }
    Ok(norm)
}

#[cfg(any(windows, test))]
pub(crate) fn is_safe_ascii_token(raw: &str, allow_leading_option: bool) -> bool {
    let Some(first) = raw.as_bytes().first() else {
        return false;
    };
    if !allow_leading_option && *first == b'-' {
        return false;
    }
    raw.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'.' | b'-' | b'_' | b'/' | b':' | b'@' | b'=' | b'+' | b'~'
            )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_option_injection_metacharacters_and_nul_in_slugs() {
        for bad in [
            "",
            "-rf",
            "/model",
            "claude opus",
            "a;rm",
            "a&b",
            "a|b",
            "a\u{0}b",
            "a\nb",
            "\"quoted\"",
            "模型",
        ] {
            assert!(validate_model_slug(bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            validate_model_slug(" claude-opus-4-6 ").ok().as_deref(),
            Some("claude-opus-4-6")
        );
        assert_eq!(
            validate_model_slug("gpt-5.3-codex").ok().as_deref(),
            Some("gpt-5.3-codex")
        );
        let over = format!("{}!", "a".repeat(128));
        assert!(validate_model_slug(&over).is_err());
        assert_eq!(validate_effort("HIGH").ok().as_deref(), Some("high"));
        assert!(validate_effort("turbo").is_err());
        assert!(!is_safe_ascii_token("-x", false));
        assert!(is_safe_ascii_token("-x", true));
        assert!(!is_safe_ascii_token("a b", true));
        assert!(!is_safe_ascii_token("a&b", true));
        assert!(!is_safe_ascii_token("a\u{0}", true));
    }
}
