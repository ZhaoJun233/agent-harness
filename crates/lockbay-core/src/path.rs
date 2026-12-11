use alloc::{format, string::String};
use core::{fmt, str::FromStr};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PathError {
    #[error("Invalid control character in path")]
    Control,
    #[error("Trailing dot or space in path segment is not allowed")]
    Trailing,
    #[error("Absolute paths are not allowed")]
    Absolute,
    #[error("Path traversal is not allowed")]
    Traversal,
    #[error("Invalid colon in path")]
    Colon,
    #[error("Reserved device name in path is not allowed")]
    Device,
    #[error("Access to .git and .harness paths is forbidden")]
    Internal,
    #[error("Access to .lockbay paths is forbidden")]
    Lockbay,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConfinedRelPath(String);

impl FromStr for ConfinedRelPath {
    type Err = PathError;
    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        if raw.contains(['\0', '\n', '\r']) {
            return Err(PathError::Control);
        }
        if raw.trim().is_empty() {
            return Ok(Self::default());
        }
        let slash = raw.replace('\\', "/");
        if slash.split('/').any(|p| {
            !matches!(p, "." | "..") && (p.ends_with('.') || p.ends_with(char::is_whitespace))
        }) {
            return Err(PathError::Trailing);
        }
        let s = slash.trim();
        if s.starts_with('/') || matches!(s.as_bytes(), [c, b':', ..] if c.is_ascii_alphabetic()) {
            return Err(PathError::Absolute);
        }
        let mut path = String::new();
        for part in s.split('/').filter(|p| !matches!(*p, "" | ".")) {
            if part == ".." {
                return Err(PathError::Traversal);
            }
            if part.contains(':') {
                return Err(PathError::Colon);
            }
            let name = part.to_ascii_lowercase();
            let device = name.split('.').next().unwrap_or("").trim_end_matches(' ');
            if matches!(device, "nul" | "con" | "prn" | "aux" | "conin$" | "conout$")
                || ["com", "lpt"].iter().any(|p| {
                    device.strip_prefix(p).is_some_and(|s| {
                        matches!(
                            s,
                            "1" | "2"
                                | "3"
                                | "4"
                                | "5"
                                | "6"
                                | "7"
                                | "8"
                                | "9"
                                | "\u{b9}"
                                | "\u{b2}"
                                | "\u{b3}"
                        )
                    })
                })
            {
                return Err(PathError::Device);
            }
            if matches!(name.as_str(), ".git" | ".harness") {
                return Err(PathError::Internal);
            }
            if name == ".lockbay" {
                return Err(PathError::Lockbay);
            }
            if !path.is_empty() {
                path.push('/');
            }
            path.push_str(part);
        }
        Ok(Self(path))
    }
}

impl ConfinedRelPath {
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn is_sensitive(&self) -> bool {
        self.0.split('/').any(sensitive_name)
    }
}

impl fmt::Display for ConfinedRelPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

pub fn sensitive_name(name: &str) -> bool {
    let s = name.to_lowercase();
    s.starts_with(".env")
        || [".pem", ".key", ".p12", ".pfx", ".keystore"]
            .iter()
            .any(|ext| s.ends_with(ext))
        || ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]
            .iter()
            .any(|n| s == *n || s.strip_prefix(n).is_some_and(|t| t.starts_with('.')))
}

fn env_name(s: &str) -> bool {
    matches!(s, ".env" | ".envrc") || s.starts_with(".env.") || s.starts_with(".envrc.")
}

fn public_template(s: &str) -> bool {
    env_name(s)
        && [".example", ".sample", ".template", ".dist"]
            .iter()
            .any(|e| s.ends_with(e))
}

pub fn private_env(name: &str) -> bool {
    let s = name.to_ascii_lowercase();
    env_name(&s) && !public_template(&s)
}

pub fn git_sensitive_name(name: &str) -> bool {
    sensitive_name(name) && !public_template(&name.to_lowercase())
}

pub fn content_etag(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
