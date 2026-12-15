mod builtin;
mod disclosure;
mod loader;
mod parser;
mod registry;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::io;

pub use disclosure::{render_index_json, render_launch_prompt, write_index_file};
pub use registry::SkillRegistry;

pub const MAX_SKILLS_PER_TIER: usize = 64;
pub const MAX_SKILL_BYTES: usize = 32 * 1024;

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    Builtin,
    User,
    Project,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SkillSummary {
    pub id: String,
    pub name: String,
    pub trigger_summary: String,
    pub scope: SkillScope,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SkillDocument {
    pub id: String,
    pub name: String,
    pub trigger_summary: String,
    pub scope: SkillScope,
    pub body: String,
}

impl SkillDocument {
    pub fn summary(&self) -> SkillSummary {
        SkillSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            trigger_summary: self.trigger_summary.clone(),
            scope: self.scope,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SkillIndex {
    pub version: u32,
    pub skills: Vec<SkillSummary>,
}

#[derive(Debug, thiserror::Error)]
pub enum SkillError {
    #[error("invalid skill id: '{0}'")]
    InvalidId(String),
    #[error("skill not found: '{0}'")]
    NotFound(String),
    #[error("invalid skill configuration: {0}")]
    Invalid(String),
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// 校验 Skill ID：允许点分隔命名空间（如 `lockbay.kernel`），拒绝路径分隔、连续点与系统保留设备名。
pub fn validate_skill_id(raw: &str) -> Result<(), SkillError> {
    let bytes = raw.as_bytes();
    if !(1..=64).contains(&bytes.len())
        || !bytes[0].is_ascii_alphanumeric()
        || raw.ends_with('.')
        || raw.contains("..")
        || !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(SkillError::InvalidId(raw.to_owned()));
    }
    for segment in raw.split('.') {
        if segment.is_empty() || is_reserved_device(segment) {
            return Err(SkillError::InvalidId(raw.to_owned()));
        }
    }
    Ok(())
}

fn is_reserved_device(segment: &str) -> bool {
    matches!(
        segment.to_ascii_uppercase().as_bytes(),
        b"CON"
            | b"PRN"
            | b"AUX"
            | b"NUL"
            | [b'C', b'O', b'M', b'1'..=b'9']
            | [b'L', b'P', b'T', b'1'..=b'9']
    )
}
