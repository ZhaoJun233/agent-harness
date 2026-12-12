use crate::Result;
use regex::Regex;
use std::{collections::BTreeSet, fs, path::Path};
use walkdir::WalkDir;

fn check_enum_parity(fe_dir: &Path) -> Result {
    let proto = fs::read_to_string(fe_dir.join("src/types/protocol.ts"))?;
    let item_re = Regex::new(r#""([^"]+)""#)?;
    let expected: &[(&str, &[&str])] = &[
        (
            "ErrorCodeSchema",
            &[
                "VALIDATION_ERROR",
                "UNAUTHORIZED",
                "FORBIDDEN",
                "NOT_FOUND",
                "CONFLICT",
                "GIT_ERROR",
                "PROCESS_ERROR",
                "INTERNAL_ERROR",
            ],
        ),
        (
            "TaskStatusSchema",
            &[
                "PENDING",
                "RUNNING",
                "WAITING_APPROVAL",
                "VERIFYING",
                "COMPLETED",
                "FAILED",
            ],
        ),
        (
            "AgentStatusSchema",
            &[
                "IDLE",
                "RUNNING",
                "WAITING_APPROVAL",
                "VERIFYING",
                "STOPPED",
                "FAILED",
            ],
        ),
        ("RiskLevelSchema", &["SAFE", "REQUIRES_APPROVAL", "BLOCKED"]),
        (
            "CliPresetIdSchema",
            &["claude", "codex", "gemini", "shell", "custom"],
        ),
    ];
    for (schema, values) in expected {
        let pat = format!(
            r"(?s)export\s+const\s+{}\s*=\s*z\.enum\(\s*\[(.*?)\]\s*\)",
            regex::escape(schema)
        );
        let cap = Regex::new(&pat)?
            .captures(&proto)
            .ok_or_else(|| format!("frontend/src/types/protocol.ts: missing {schema}"))?;
        let actual: BTreeSet<&str> = item_re
            .captures_iter(&cap[1])
            .filter_map(|c| c.get(1).map(|m| m.as_str()))
            .collect();
        let want: BTreeSet<&str> = values.iter().copied().collect();
        if actual != want {
            return Err(format!(
                "protocol.ts enum drift for {schema}: expected {want:?}, got {actual:?}"
            )
            .into());
        }
    }
    Ok(())
}

fn check_scripts_and_markdown(root: &Path) -> Result {
    let banner = Regex::new(r"(?:#|//)\s*={4,}")?;
    let pydoc = Regex::new(r"(?m)^\s*(?:Args|Returns|Raises):\s*$")?;
    for entry in WalkDir::new(root.join("scripts")) {
        let entry = entry?;
        let path = entry.path();
        if !entry.file_type().is_file() || path.extension().is_none_or(|e| e != "py") {
            continue;
        }
        let text = fs::read_to_string(path)?;
        if banner.is_match(&text) || pydoc.is_match(&text) {
            return Err(format!(
                "{}: disallowed banner or Args/Returns/Raises boilerplate",
                path.strip_prefix(root)?.display()
            )
            .into());
        }
    }
    let link_re = Regex::new(r"\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)")?;
    let mut docs = Vec::new();
    for entry in fs::read_dir(root)? {
        let path = entry?.path();
        if path.is_file() && path.extension().is_some_and(|e| e == "md") {
            docs.push(path);
        }
    }
    let docs_dir = root.join("docs");
    if docs_dir.is_dir() {
        for entry in WalkDir::new(&docs_dir) {
            let entry = entry?;
            let path = entry.path();
            if entry.file_type().is_file()
                && path.extension().is_some_and(|e| e == "md")
                && !path.components().any(|c| c.as_os_str() == "plans")
            {
                docs.push(path.to_path_buf());
            }
        }
    }
    for doc in docs {
        let text = fs::read_to_string(&doc)?;
        for cap in link_re.captures_iter(&text) {
            let target = &cap[1];
            if target.starts_with("http://")
                || target.starts_with("https://")
                || target.starts_with("mailto:")
            {
                continue;
            }
            if !doc.parent().unwrap_or(root).join(target).exists() {
                return Err(format!(
                    "{}: broken relative Markdown link `{target}`",
                    doc.strip_prefix(root)?.display()
                )
                .into());
            }
        }
    }
    Ok(())
}

/// 校验前后端协议枚举对齐、脚本注释模板红线及受控 Markdown 相对链接完整性。
pub(super) fn check(root: &Path) -> Result {
    check_enum_parity(&root.join("frontend"))?;
    check_scripts_and_markdown(root)
}
