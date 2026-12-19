#[cfg(any(windows, test))]
use super::slug::is_safe_ascii_token;
#[cfg(windows)]
use super::win_cmd::LaunchSpec;
#[cfg(any(windows, test))]
use super::win_cmd::reject_nonlocal_path_str;
#[cfg(any(windows, test))]
use crate::artifacts::{ArtifactError as E, Result};
#[cfg(any(windows, test))]
use std::path::Path;

#[cfg(any(windows, test))]
const VALUE_FLAGS: &[&str] = &[
    "--output-format",
    "--model",
    "--effort",
    "--reasoning-effort",
    "--permission-mode",
    "--permission-prompts",
    "-m",
    "-c",
    "-s",
];
#[cfg(any(windows, test))]
const BOOL_FLAGS: &[&str] = &[
    "--print",
    "--verbose",
    "--json",
    "--version",
    "--dangerously-bypass-approvals-and-sandbox",
];
#[cfg(any(windows, test))]
const BATCH_FLAGS: &[&str] = &[
    "--print",
    "--output-format",
    "--verbose",
    "--model",
    "--effort",
    "--reasoning-effort",
    "--json",
    "--version",
    "--permission-mode",
    "--permission-prompts",
    "--dangerously-bypass-approvals-and-sandbox",
    "-m",
    "-c",
    "-s",
];

#[cfg(any(windows, test))]
pub(super) fn is_batch_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
}

#[cfg(any(windows, test))]
fn validate_batch_program(raw: &str) -> Result<String> {
    reject_nonlocal_path_str(raw).map_err(|_| {
        E::Invalid("Unsafe batch program path (must be a local absolute path)".into())
    })?;
    if raw.is_empty() || !raw.is_ascii() {
        return Err(E::Invalid(
            "Unsafe batch program path (empty or lossy encoding)".into(),
        ));
    }
    if !raw.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b' ' | b'\\' | b'/' | b':' | b'.' | b'_' | b'-' | b'+' | b'~'
            )
    }) {
        return Err(E::Invalid(
            "Unsafe batch program path (rejected characters include parentheses, %, !, &, quotes)"
                .into(),
        ));
    }
    let bytes = raw.as_bytes();
    let drive_abs = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    let path = Path::new(raw);
    if !drive_abs || !path.is_absolute() || !is_batch_path(path) {
        return Err(E::Invalid(
            "Batch program must be an absolute local drive .cmd/.bat path".into(),
        ));
    }
    Ok(raw.to_owned())
}

#[cfg(any(windows, test))]
fn validate_batch_token(token: &str) -> Result<()> {
    if BATCH_FLAGS.contains(&token) {
        return Ok(());
    }
    if token.starts_with('-') || token.starts_with('/') {
        return Err(E::Invalid(format!(
            "Unsafe batch option or option-masquerading value: '{token}'"
        )));
    }
    if !is_safe_ascii_token(token, false) {
        return Err(E::Invalid(format!("Unsafe batch argument: '{token}'")));
    }
    Ok(())
}

/// Positional validation: value flags must be followed by a non-option, non-flag token.
#[cfg(any(windows, test))]
fn validate_batch_args(args: &[String]) -> Result<()> {
    let mut idx = 0;
    while idx < args.len() {
        let token = args[idx].as_str();
        if VALUE_FLAGS.contains(&token) {
            let Some(value) = args.get(idx + 1) else {
                return Err(E::Invalid(format!(
                    "Batch flag '{token}' is missing its value"
                )));
            };
            if BATCH_FLAGS.contains(&value.as_str()) {
                return Err(E::Invalid(format!(
                    "Batch flag '{token}' value slot cannot be occupied by option '{value}'"
                )));
            }
            validate_batch_token(value)?;
            idx += 2;
            continue;
        }
        if BOOL_FLAGS.contains(&token) {
            idx += 1;
            continue;
        }
        validate_batch_token(token)?;
        if token.starts_with('-') || token.starts_with('/') {
            return Err(E::Invalid(format!("Unsafe batch option: '{token}'")));
        }
        idx += 1;
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn prepare_windows_batch(exe: &Path, args: &[String]) -> Result<LaunchSpec> {
    let raw_program = exe
        .to_str()
        .ok_or_else(|| E::Invalid("Unsafe batch program path (lossy encoding)".into()))?;
    let program = validate_batch_program(raw_program)?;
    validate_batch_args(args)?;
    let mut line = format!("\"{program}\"");
    for arg in args {
        line.push_str(&format!(" \"{arg}\""));
    }
    let cmd = super::win_cmd::cmd_exe()?;
    Ok(LaunchSpec {
        program: cmd,
        args: Vec::new(),
        raw_tail: Some(format!("/d /v:off /s /c \"{line}\"")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_grammar_rejects_options_nul_metachars_and_lossy_special_paths() {
        assert!(validate_batch_token("--model").is_ok());
        assert!(validate_batch_token("claude-opus-4-6").is_ok());
        assert!(validate_batch_token("model_reasoning_effort=high").is_ok());
        for bad in [
            "-e", "/x", "--evil", "a b", "a&b", "a|b", "a%PATH%", "a!b", "a^b", "a>b", "a\u{0}b",
            "a\nb", "a\"b", "模型",
        ] {
            assert!(validate_batch_token(bad).is_err(), "{bad:?}");
        }
        for special in [
            "C:\\Program Files (x86)\\Tool\\run.cmd",
            "C:\\100%\\run.cmd",
            "C:\\Tools!\\run.cmd",
            "C:\\A&B\\run.cmd",
            "C:\\Temp\\工具\\run.cmd",
            "\\\\server\\share\\run.cmd",
            "//server/share/run.cmd",
            "C:run.cmd",
            "relative\\run.cmd",
        ] {
            assert!(validate_batch_program(special).is_err(), "{special}");
        }
        let ok = validate_batch_program("C:\\Program Files\\Tool\\run.cmd");
        assert_eq!(ok.is_ok(), cfg!(windows), "windows drive path semantics");

        let bad_args = vec!["--model".to_owned(), "--permission-mode".to_owned()];
        assert!(validate_batch_args(&bad_args).is_err());
        let ok_args = vec![
            "--model".to_owned(),
            "claude-opus-4-6".to_owned(),
            "--permission-mode".to_owned(),
            "manual".to_owned(),
        ];
        assert!(validate_batch_args(&ok_args).is_ok());
        let missing = vec!["-c".to_owned()];
        assert!(validate_batch_args(&missing).is_err());
    }
}
