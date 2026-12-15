use super::{SkillDocument, SkillError, SkillScope};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TomlSkill {
    version: i64,
    name: String,
    trigger_summary: String,
    body: String,
}

pub(super) fn parse_markdown_skill(
    id: &str,
    raw: &str,
    scope: SkillScope,
) -> Result<SkillDocument, SkillError> {
    let mut name: Option<String> = None;
    let mut summary: Option<String> = None;
    let mut body = raw.trim();
    if let Some(rest) = body
        .strip_prefix("---\n")
        .or_else(|| body.strip_prefix("---\r\n"))
        && let Some((fm, after)) = rest.split_once("\n---")
    {
        for line in fm.lines() {
            if let Some((key, val)) = line.split_once(':') {
                let value = val.trim().trim_matches('"').trim_matches('\'').trim();
                match key.trim() {
                    "name" if !value.is_empty() => name = Some(value.to_owned()),
                    "trigger_summary" | "description" if !value.is_empty() => {
                        summary = Some(value.to_owned());
                    }
                    _ => {}
                }
            }
        }
        body = after.trim();
    }
    let resolved_name = name
        .or_else(|| {
            body.lines()
                .find_map(|l| l.trim().strip_prefix("# ").map(str::trim))
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| id.to_owned());
    let resolved_summary = summary
        .or_else(|| {
            body.lines()
                .map(str::trim)
                .find(|l| !l.is_empty() && !l.starts_with('#'))
                .map(|l| l.chars().take(160).collect())
        })
        .unwrap_or_else(|| resolved_name.clone());
    if body.is_empty() {
        return Err(SkillError::Invalid(format!("{id}: empty SKILL.md body")));
    }
    Ok(SkillDocument {
        id: id.to_owned(),
        name: resolved_name,
        trigger_summary: resolved_summary,
        scope,
        body: body.to_owned(),
    })
}

pub(super) fn parse_toml_skill(
    id: &str,
    raw: &str,
    scope: SkillScope,
) -> Result<SkillDocument, SkillError> {
    let parsed: TomlSkill = toml::from_str(raw)
        .map_err(|_| SkillError::Invalid(format!("{id}: invalid TOML skill")))?;
    if parsed.version != 1
        || parsed.name.trim().is_empty()
        || parsed.trigger_summary.trim().is_empty()
        || parsed.body.trim().is_empty()
    {
        return Err(SkillError::Invalid(format!(
            "{id}: version=1 and non-empty name/trigger_summary/body required"
        )));
    }
    Ok(SkillDocument {
        id: id.to_owned(),
        name: parsed.name.trim().to_owned(),
        trigger_summary: parsed.trigger_summary.trim().to_owned(),
        scope,
        body: parsed.body,
    })
}
