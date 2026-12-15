use alloc::{format, string::String};
use core::{fmt, str::FromStr};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use sha2::{Digest, Sha256};

#[derive(Debug, thiserror::Error)]
pub enum InvalidId {
    #[error("String should match pattern '^[a-zA-Z0-9][a-zA-Z0-9_-]{{0,63}}$'")]
    Format,
    #[error("Value error, Reserved device name is not allowed as ID: '{0}'")]
    Reserved(String),
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SafeId(String);

impl SafeId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Serialize for SafeId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for SafeId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        raw.parse::<Self>().map_err(de::Error::custom)
    }
}

impl FromStr for SafeId {
    type Err = InvalidId;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let bytes = raw.as_bytes();
        let reserved = matches!(
            raw.to_ascii_uppercase().as_bytes(),
            b"CON"
                | b"PRN"
                | b"AUX"
                | b"NUL"
                | [b'C', b'O', b'M', b'1'..=b'9']
                | [b'L', b'P', b'T', b'1'..=b'9']
        );
        if (1..=64).contains(&bytes.len())
            && bytes[0].is_ascii_alphanumeric()
            && bytes
                .iter()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            if reserved {
                Err(InvalidId::Reserved(raw.into()))
            } else {
                Ok(Self(raw.into()))
            }
        } else {
            Err(InvalidId::Format)
        }
    }
}

impl fmt::Display for SafeId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct WorkspaceId(String);

impl WorkspaceId {
    /// The caller supplies the resolved native path, exactly as it appears on the wire.
    pub fn for_resolved_root(root: &str) -> Self {
        let digest = format!("{:x}", Sha256::digest(root.as_bytes()));
        Self(format!("ws-{}", &digest[..12]))
    }
}

impl fmt::Display for WorkspaceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifiers_match_the_wire_grammar_and_device_exclusions() {
        for invalid in ["", "-a", "id/child", "nUL", "Com9", "Lpt1", "\u{e9}"] {
            assert!(invalid.parse::<SafeId>().is_err(), "{invalid}");
        }
        for valid in ["a", "COM0", "worker_1-x", &"a".repeat(64)] {
            assert!(valid.parse::<SafeId>().is_ok(), "{valid}");
        }
        assert!("a".repeat(65).parse::<SafeId>().is_err());
    }

    #[test]
    fn id_uses_the_first_twelve_lowercase_sha256_digits() {
        assert_eq!(
            format!("{}", WorkspaceId::for_resolved_root("abc")),
            "ws-ba7816bf8f01"
        );
    }
}
