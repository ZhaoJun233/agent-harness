use crate::{Result, parity};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};
use walkdir::WalkDir;

const BANNED_FE_DEPS: &[&str] = &["redux", "@reduxjs/toolkit", "monaco-editor"];
const ALLOWED_FE_DIRS: &[&str] = &["types", "services", "hooks", "components"];
const ALLOWED_FE_ROOTS: &[&str] = &[
    "App.tsx",
    "main.tsx",
    "vite-env.d.ts",
    "index.css",
    "App.css",
];

fn strip_jsonc(raw: &str) -> Result<String> {
    let token_re = Regex::new(r#"(?s)"(?:\\.|[^"\\])*"|(//[^\n]*|/\*.*?\*/)"#)?;
    let no_comments = token_re.replace_all(raw, |caps: &regex::Captures<'_>| {
        if caps.get(1).is_some() {
            ""
        } else {
            caps.get(0).map_or("", |m| m.as_str())
        }
        .to_owned()
    });
    let comma_re = Regex::new(r",\s*([}\]])")?;
    Ok(comma_re.replace_all(&no_comments, "$1").into_owned())
}

fn resolve_tsconfig_opts(
    path: &Path,
    seen: &mut HashSet<PathBuf>,
) -> Result<(Option<bool>, Option<bool>)> {
    let resolved = path.canonicalize()?;
    if !seen.insert(resolved.clone()) {
        return Ok((None, None));
    }
    let doc: Value = serde_json::from_str(&strip_jsonc(&fs::read_to_string(&resolved)?)?)?;
    let mut base = (None, None);
    if let Some(ext) = doc
        .get("extends")
        .and_then(Value::as_str)
        .filter(|s| s.starts_with('.'))
    {
        let parent = resolved.parent().unwrap_or(Path::new(".")).join(ext);
        let target = if parent.is_file() {
            parent
        } else {
            parent.with_extension("json")
        };
        if target.is_file() {
            base = resolve_tsconfig_opts(&target, seen)?;
        }
    }
    let opts = doc.get("compilerOptions");
    let strict = opts
        .and_then(|o| o.get("strict"))
        .and_then(Value::as_bool)
        .or(base.0);
    let indexed = opts
        .and_then(|o| o.get("noUncheckedIndexedAccess"))
        .and_then(Value::as_bool)
        .or(base.1);
    Ok((strict, indexed))
}

fn check_tsconfig(fe_dir: &Path) -> Result {
    let tsconfigs: Vec<PathBuf> = ["tsconfig.json", "tsconfig.app.json"]
        .into_iter()
        .map(|n| fe_dir.join(n))
        .filter(|p| p.is_file())
        .collect();
    if tsconfigs.is_empty() {
        return Err("frontend/tsconfig.json is required".into());
    }
    for cfg in &tsconfigs {
        let doc: Value = serde_json::from_str(&strip_jsonc(&fs::read_to_string(cfg)?)?)?;
        if let Some(opts) = doc.get("compilerOptions") {
            if opts.get("strict").and_then(Value::as_bool) == Some(false) {
                return Err(format!("{}: disables strict mode", cfg.display()).into());
            }
            if opts
                .get("noUncheckedIndexedAccess")
                .and_then(Value::as_bool)
                == Some(false)
            {
                return Err(format!("{}: disables noUncheckedIndexedAccess", cfg.display()).into());
            }
        }
    }
    let active = if fe_dir.join("tsconfig.app.json").is_file() {
        fe_dir.join("tsconfig.app.json")
    } else {
        fe_dir.join("tsconfig.json")
    };
    let (strict, indexed) = resolve_tsconfig_opts(&active, &mut HashSet::new())?;
    if strict != Some(true) || indexed != Some(true) {
        return Err(format!(
            "{}: must resolve strict and noUncheckedIndexedAccess to true",
            active.display()
        )
        .into());
    }
    Ok(())
}

fn check_frontend_layers(root: &Path, fe_dir: &Path) -> Result {
    let pkg: Value = serde_json::from_str(&fs::read_to_string(fe_dir.join("package.json"))?)?;
    for section in ["dependencies", "devDependencies"] {
        if let Some(map) = pkg.get(section).and_then(Value::as_object) {
            for banned in BANNED_FE_DEPS {
                if map.contains_key(*banned) {
                    return Err(
                        format!("frontend/package.json: banned dependency `{banned}`").into(),
                    );
                }
            }
        }
    }
    let src_dir = fe_dir.join("src");
    let import_re = Regex::new(
        r#"(?:from|import)\s*\(?\s*["'`](?:(?:\.\.?/)+|@/|src/)?(types|services|hooks|components|[a-zA-Z0-9_-]+)(?:/|["'`])"#,
    )?;
    for entry in fs::read_dir(&src_dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let allowed = if entry.file_type()?.is_dir() {
            ALLOWED_FE_DIRS
        } else {
            ALLOWED_FE_ROOTS
        };
        if !allowed.contains(&name.as_str()) {
            return Err(format!("frontend/src: unexpected entry `{name}`").into());
        }
        if entry.file_type()?.is_file() && (name.ends_with(".ts") || name.ends_with(".tsx")) {
            let text = fs::read_to_string(entry.path())?;
            if import_re
                .captures_iter(&text)
                .any(|c| c.get(1).is_some_and(|m| m.as_str() == "services"))
            {
                return Err(
                    format!("frontend/src/{name}: must not import services/ directly").into(),
                );
            }
        }
    }
    let layer_rules: &[(&str, &[&str])] = &[
        ("types", &["services", "hooks", "components"]),
        ("services", &["hooks", "components"]),
        ("hooks", &["components"]),
        ("components", &["services"]),
    ];
    for (layer, forbidden) in layer_rules {
        let dir = src_dir.join(layer);
        if !dir.is_dir() {
            continue;
        }
        for entry in WalkDir::new(&dir) {
            let entry = entry?;
            let path = entry.path();
            if !entry.file_type().is_file()
                || !matches!(
                    path.extension().and_then(|e| e.to_str()),
                    Some("ts" | "tsx")
                )
            {
                continue;
            }
            let text = fs::read_to_string(path)?;
            for cap in import_re.captures_iter(&text) {
                if let Some(target) = cap.get(1).map(|m| m.as_str())
                    && forbidden.contains(&target)
                {
                    let rel = path.strip_prefix(root)?.display();
                    return Err(format!(
                        "{rel}: violates frontend layer boundary (`{layer}` -> `{target}`)"
                    )
                    .into());
                }
            }
        }
    }
    check_frontend_rules(root, &src_dir)
}

fn check_frontend_rules(root: &Path, src_dir: &Path) -> Result {
    let direct_io = Regex::new(r"\bfetch\s*\(|\bnew\s+(?:(?:window|globalThis)\.)?WebSocket\s*\(")?;
    let ts_suppress = Regex::new(r"@ts-(?:ignore|expect-error|nocheck)")?;
    let mutable_top = Regex::new(r"(?m)^(?:export\s+)?(?:let|var)\s+")?;
    let banner = Regex::new(r"(?:#|//)\s*={4,}")?;
    let jsdoc = Regex::new(r"@param\b|@returns?\b")?;
    for entry in WalkDir::new(src_dir) {
        let entry = entry?;
        let path = entry.path();
        if !entry.file_type().is_file()
            || !matches!(
                path.extension().and_then(|e| e.to_str()),
                Some("ts" | "tsx")
            )
        {
            continue;
        }
        let rel = path
            .strip_prefix(root)?
            .to_string_lossy()
            .replace('\\', "/");
        let text = fs::read_to_string(path)?;
        if ts_suppress.is_match(&text) {
            return Err(format!("{rel}: contains banned TS suppression comment").into());
        }
        if !rel.starts_with("frontend/src/services/") && direct_io.is_match(&text) {
            return Err(
                format!("{rel}: must delegate HTTP/WS calls exclusively to services/").into(),
            );
        }
        if rel.starts_with("frontend/src/services/") && mutable_top.is_match(&text) {
            return Err(format!("{rel}: mutable top-level let/var binding in services/").into());
        }
        if banner.is_match(&text) || jsdoc.is_match(&text) {
            return Err(format!("{rel}: disallowed banner or JSDoc boilerplate comment").into());
        }
    }
    Ok(())
}

/// 校验前端分层边界、TS 配置严格性、枚举对齐、注释模板红线及 Markdown 相对链接。
pub(super) fn check(root: &Path) -> Result {
    let fe_dir = root.join("frontend");
    check_frontend_layers(root, &fe_dir)?;
    check_tsconfig(&fe_dir)?;
    parity::check(root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_jsonc_comments_and_trailing_commas() -> Result {
        let raw = "{\n  // comment\n  \"strict\": true,\n  /* block */\n}\n";
        let val: Value = serde_json::from_str(&strip_jsonc(raw)?)?;
        assert_eq!(val["strict"], Value::Bool(true));
        Ok(())
    }
}
