use crate::child_env;
use chrono::{DateTime, Utc};
use lockbay_core::{CapMask, GoalId, ProcessId, ProcessKind, RedactedSecret};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    ffi::OsString,
    sync::RwLock,
};
use uuid::Uuid;

pub const PROC_TOKEN_ENV: &str = "LOCKBAY_PROC_TOKEN";

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum TokenError {
    #[error("unauthorized process token")]
    Unauthorized,
    #[error("process lacks required capability mask")]
    Forbidden { required: CapMask, actual: CapMask },
    #[error("invalid process token claims: {0}")]
    InvalidClaims(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewTokenClaims {
    pub workspace_id: String,
    pub goal_id: GoalId,
    pub process_id: ProcessId,
    pub kind: ProcessKind,
    pub cap_mask: CapMask,
    pub depth: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessClaims {
    pub workspace_id: String,
    pub goal_id: GoalId,
    pub process_id: ProcessId,
    pub kind: ProcessKind,
    pub cap_mask: CapMask,
    pub depth: u32,
    pub issued_at: DateTime<Utc>,
}

struct TokenEntry {
    digest: [u8; 32],
    secret: RedactedSecret<String>,
    claims: ProcessClaims,
}

#[derive(Default)]
struct RegistryState {
    by_digest: HashMap<[u8; 32], ProcessId>,
    by_process: HashMap<ProcessId, TokenEntry>,
}

/// 内存态单进程短生命期令牌注册表：CSPRNG 256-bit 令牌 + 恒定时间比对 + 即时吊销。
#[derive(Default)]
pub struct ProcessTokenRegistry {
    state: RwLock<RegistryState>,
}

fn sha256_bytes(raw: &str) -> [u8; 32] {
    let digest = Sha256::digest(raw.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn generate_token() -> RedactedSecret<String> {
    // 组合两个 OS CSPRNG UUIDv4 产生 256-bit 高熵随机令牌。
    let raw = format!("lbp_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    RedactedSecret::new(raw)
}

impl ProcessTokenRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn issue(&self, spec: NewTokenClaims) -> Result<RedactedSecret<String>, TokenError> {
        if spec.workspace_id.trim().is_empty() {
            return Err(TokenError::InvalidClaims(
                "workspace_id must be non-empty".into(),
            ));
        }
        if !spec.cap_mask.valid_for_kind(spec.kind) {
            return Err(TokenError::InvalidClaims(format!(
                "cap_mask exceeds allowed boundary for {}",
                spec.kind
            )));
        }
        let secret = generate_token();
        let digest = sha256_bytes(secret.expose());
        let claims = ProcessClaims {
            workspace_id: spec.workspace_id,
            goal_id: spec.goal_id,
            process_id: spec.process_id.clone(),
            kind: spec.kind,
            cap_mask: spec.cap_mask,
            depth: spec.depth,
            issued_at: Utc::now(),
        };
        let mut guard = self
            .state
            .write()
            .map_err(|_| TokenError::InvalidClaims("token registry lock poisoned".into()))?;
        if let Some(old) = guard.by_process.remove(&spec.process_id) {
            guard.by_digest.remove(&old.digest);
        }
        guard.by_digest.insert(digest, spec.process_id.clone());
        guard.by_process.insert(
            spec.process_id,
            TokenEntry {
                digest,
                secret: secret.clone(),
                claims,
            },
        );
        Ok(secret)
    }

    pub fn authenticate(&self, raw_token: &str) -> Result<ProcessClaims, TokenError> {
        if raw_token.is_empty() {
            return Err(TokenError::Unauthorized);
        }
        let digest = sha256_bytes(raw_token);
        let guard = self.state.read().map_err(|_| TokenError::Unauthorized)?;
        let Some(proc_id) = guard.by_digest.get(&digest) else {
            return Err(TokenError::Unauthorized);
        };
        let Some(entry) = guard.by_process.get(proc_id) else {
            return Err(TokenError::Unauthorized);
        };
        if !entry.secret.matches_bytes(raw_token.as_bytes()) {
            return Err(TokenError::Unauthorized);
        }
        Ok(entry.claims.clone())
    }

    pub fn authorize(
        &self,
        raw_token: &str,
        required: CapMask,
    ) -> Result<ProcessClaims, TokenError> {
        let claims = self.authenticate(raw_token)?;
        if !claims.cap_mask.contains(required) {
            return Err(TokenError::Forbidden {
                required,
                actual: claims.cap_mask,
            });
        }
        Ok(claims)
    }

    pub fn revoke_process(&self, process_id: &ProcessId) -> bool {
        let Ok(mut guard) = self.state.write() else {
            return false;
        };
        if let Some(entry) = guard.by_process.remove(process_id) {
            guard.by_digest.remove(&entry.digest);
            true
        } else {
            false
        }
    }

    pub fn revoke_goal(&self, goal_id: &GoalId) -> usize {
        let Ok(mut guard) = self.state.write() else {
            return 0;
        };
        let victims: Vec<(ProcessId, [u8; 32])> = guard
            .by_process
            .iter()
            .filter(|(_, entry)| entry.claims.goal_id == *goal_id)
            .map(|(id, entry)| (id.clone(), entry.digest))
            .collect();
        let count = victims.len();
        for (proc_id, digest) in victims {
            guard.by_process.remove(&proc_id);
            guard.by_digest.remove(&digest);
        }
        count
    }
}

/// 构造派生子进程环境：继承 `child_env` 严格白名单，仅注入单进程 `LOCKBAY_PROC_TOKEN`，绝不透传 `LOCKBAY_TOKEN`。
pub fn child_process_env(token: &RedactedSecret<String>) -> BTreeMap<OsString, OsString> {
    let mut env = child_env::inherited();
    env.retain(|key, _| !key.eq_ignore_ascii_case("LOCKBAY_TOKEN"));
    env.insert(
        OsString::from(PROC_TOKEN_ENV),
        OsString::from(token.expose()),
    );
    env
}
