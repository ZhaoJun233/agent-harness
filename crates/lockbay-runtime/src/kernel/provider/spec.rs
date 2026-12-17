use lockbay_core::{IsolationMode, PermissionMode, ProcessKind};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Provider {
    Claude,
    Codex,
    Gemini,
    Shell,
    Custom,
}

impl Provider {
    pub(crate) fn parse(preset_id: &str) -> Option<Self> {
        match preset_id {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "gemini" => Some(Self::Gemini),
            "shell" => Some(Self::Shell),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
            Self::Shell => "shell",
            Self::Custom => "custom",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OsFamily {
    Windows,
    Unix,
}

impl OsFamily {
    pub(crate) const fn host() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Unix
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LaunchKind {
    Launch,
    Resume,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum VersionClass {
    Known { major: u16, minor: u16 },
    Unknown,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct CapabilityQuery<'a> {
    pub provider: &'a str,
    pub version: Option<&'a str>,
    pub os: OsFamily,
    pub launch: LaunchKind,
    pub role: ProcessKind,
    pub isolation: IsolationMode,
    pub permission: PermissionMode,
    pub custom_script: bool,
    pub trusted_custom_script: bool,
    pub has_reference_dirs: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Capability {
    pub provider: Provider,
    pub version: VersionClass,
    pub os: OsFamily,
    pub stdin_only_input: bool,
    pub allow_custom_script: bool,
    pub allow_resume: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum CapabilityDecision {
    Supported(Capability),
    Unsupported { code: &'static str, reason: String },
}

pub(super) fn unsupported(code: &'static str, reason: impl Into<String>) -> CapabilityDecision {
    CapabilityDecision::Unsupported {
        code,
        reason: reason.into(),
    }
}

pub(super) fn min_version(provider: Provider) -> Option<(u16, u16)> {
    match provider {
        Provider::Claude => Some(super::claude::min_version()),
        Provider::Codex => Some(super::codex::min_version()),
        Provider::Gemini => Some(super::gemini::min_version()),
        Provider::Shell | Provider::Custom => None,
    }
}

pub(super) fn parse_version(raw: Option<&str>) -> Result<VersionClass, String> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(VersionClass::Unknown);
    };
    let mut parts = text
        .split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty());
    let Some(major) = parts.next().and_then(|s| s.parse::<u16>().ok()) else {
        return Err(format!("unrecognized provider version '{text}'"));
    };
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    Ok(VersionClass::Known { major, minor })
}
