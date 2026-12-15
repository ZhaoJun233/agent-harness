use super::InvalidAgentOsValue;
use alloc::{string::String, vec::Vec};
use core::{fmt, str::FromStr};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptKind {
    Text,
    Thinking,
    ToolCall,
    ToolResult,
    Diff,
    Status,
    Verdict,
    Handoff,
}

impl TranscriptKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Thinking => "thinking",
            Self::ToolCall => "tool_call",
            Self::ToolResult => "tool_result",
            Self::Diff => "diff",
            Self::Status => "status",
            Self::Verdict => "verdict",
            Self::Handoff => "handoff",
        }
    }
}

impl fmt::Display for TranscriptKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TranscriptKind {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "text" => Ok(Self::Text),
            "thinking" => Ok(Self::Thinking),
            "tool_call" => Ok(Self::ToolCall),
            "tool_result" => Ok(Self::ToolResult),
            "diff" => Ok(Self::Diff),
            "status" => Ok(Self::Status),
            "verdict" => Ok(Self::Verdict),
            "handoff" => Ok(Self::Handoff),
            _ => Err(InvalidAgentOsValue::new("transcript_kind", raw)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReviewVerdictStatus {
    Pass,
    NeedsFix,
}

impl ReviewVerdictStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "PASS",
            Self::NeedsFix => "NEEDS_FIX",
        }
    }
}

impl fmt::Display for ReviewVerdictStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ReviewVerdictStatus {
    type Err = InvalidAgentOsValue;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "PASS" => Ok(Self::Pass),
            "NEEDS_FIX" => Ok(Self::NeedsFix),
            _ => Err(InvalidAgentOsValue::new("review_verdict_status", raw)),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewFinding {
    pub severity: String,
    pub location: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewVerdict {
    pub status: ReviewVerdictStatus,
    pub summary: String,
    pub findings: Vec<ReviewFinding>,
}

impl ReviewVerdict {
    pub fn is_valid(&self) -> bool {
        !self.summary.trim().is_empty()
            && (self.status == ReviewVerdictStatus::Pass || !self.findings.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    #[test]
    fn transcript_kinds_and_review_verdict_roundtrip_and_validate() {
        for kind in [
            TranscriptKind::Text,
            TranscriptKind::Thinking,
            TranscriptKind::ToolCall,
            TranscriptKind::ToolResult,
            TranscriptKind::Diff,
            TranscriptKind::Status,
            TranscriptKind::Verdict,
            TranscriptKind::Handoff,
        ] {
            assert_eq!(kind.as_str().parse::<TranscriptKind>(), Ok(kind));
        }
        assert!("unknown".parse::<TranscriptKind>().is_err());

        for status in [ReviewVerdictStatus::Pass, ReviewVerdictStatus::NeedsFix] {
            assert_eq!(status.as_str().parse::<ReviewVerdictStatus>(), Ok(status));
        }

        let pass = ReviewVerdict {
            status: ReviewVerdictStatus::Pass,
            summary: "All checks green".into(),
            findings: vec![],
        };
        assert!(pass.is_valid());

        let invalid_needs_fix = ReviewVerdict {
            status: ReviewVerdictStatus::NeedsFix,
            summary: "Issues found".into(),
            findings: vec![],
        };
        assert!(!invalid_needs_fix.is_valid());

        let valid_needs_fix = ReviewVerdict {
            status: ReviewVerdictStatus::NeedsFix,
            summary: "1 blocking issue".into(),
            findings: vec![ReviewFinding {
                severity: "high".into(),
                location: Some("src/lib.rs:10".into()),
                message: "missing validation".into(),
            }],
        };
        assert!(valid_needs_fix.is_valid());
    }
}
