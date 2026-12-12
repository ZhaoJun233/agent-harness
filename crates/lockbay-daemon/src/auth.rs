use crate::token_acl::write_restricted_token;
use axum::http::{HeaderMap, header};
use lockbay_core::RedactedSecret;
use schemars::JsonSchema;
use serde::Serialize;
use std::{
    collections::HashMap,
    io,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const WS_TICKET_TTL: Duration = Duration::from_secs(30);
const MAX_PENDING_TICKETS: usize = 1024;

#[derive(Clone, Serialize, JsonSchema)]
pub(super) struct WsTicket {
    pub(super) ticket: String,
    pub(super) expires_in_secs: u64,
}

#[derive(Clone)]
pub(super) struct AuthState {
    inner: Arc<AuthMode>,
}

enum AuthMode {
    CompatNoAuth,
    Bearer(BearerAuth),
}

struct BearerAuth {
    token: RedactedSecret<String>,
    tickets: Mutex<HashMap<String, Instant>>,
}

impl AuthState {
    /// 初始化控制面鉴权：默认生成 64 位十六进制随机令牌（244-bit 有效熵）并受限落盘到 `<data_dir>/daemon.token`。
    pub(super) fn init(data_dir: &Path, compat_no_auth: bool) -> io::Result<Self> {
        if compat_no_auth {
            return Ok(Self {
                inner: Arc::new(AuthMode::CompatNoAuth),
            });
        }
        let raw = random_secret_hex();
        write_restricted_token(data_dir, &raw)?;
        Ok(Self {
            inner: Arc::new(AuthMode::Bearer(BearerAuth {
                token: RedactedSecret::new(raw),
                tickets: Mutex::new(HashMap::new()),
            })),
        })
    }

    pub(super) fn is_compat_no_auth(&self) -> bool {
        matches!(self.inner.as_ref(), AuthMode::CompatNoAuth)
    }

    pub(super) fn verify_bearer(&self, headers: &HeaderMap) -> bool {
        let AuthMode::Bearer(bearer) = self.inner.as_ref() else {
            return true;
        };
        let Some(raw) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        else {
            return false;
        };
        let Some(candidate) = raw.strip_prefix("Bearer ").map(str::trim) else {
            return false;
        };
        !candidate.is_empty() && bearer.token.matches_bytes(candidate.as_bytes())
    }

    /// 签发短时单次 WebSocket 票据，禁止将长效 daemon.token 拼入 WS URL Query。
    pub(super) fn issue_ws_ticket(&self) -> WsTicket {
        self.issue_ws_ticket_for(WS_TICKET_TTL)
    }

    fn issue_ws_ticket_for(&self, ttl: Duration) -> WsTicket {
        let now = Instant::now();
        let ticket = random_secret_hex();
        if let AuthMode::Bearer(bearer) = self.inner.as_ref()
            && let Ok(mut guard) = bearer.tickets.lock()
        {
            guard.retain(|_, exp| *exp > now);
            while guard.len() >= MAX_PENDING_TICKETS {
                let Some(oldest) = guard
                    .iter()
                    .min_by_key(|(_, exp)| *exp)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                guard.remove(&oldest);
            }
            guard.insert(ticket.clone(), now + ttl);
        }
        WsTicket {
            ticket,
            expires_in_secs: ttl.as_secs().max(1),
        }
    }

    /// 消费 WebSocket 单次票据：校验存在且未过期并立即移除，防止重放。
    pub(super) fn consume_ws_ticket(&self, candidate: Option<&str>) -> bool {
        let AuthMode::Bearer(bearer) = self.inner.as_ref() else {
            return true;
        };
        let Some(key) = candidate.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        let now = Instant::now();
        let Ok(mut guard) = bearer.tickets.lock() else {
            return false;
        };
        guard.retain(|_, exp| *exp > now);
        guard.remove(key).is_some_and(|exp| exp > now)
    }
}

fn random_secret_hex() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

#[cfg(test)]
mod tests {
    use super::AuthState;
    use axum::http::{HeaderMap, HeaderValue, header};
    use std::{io, time::Duration};

    #[test]
    fn token_rotation_bearer_verification_and_single_use_ticket() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!("lockbay-auth-test-{}", uuid::Uuid::new_v4()));
        let auth = AuthState::init(&dir, false)?;
        let token = std::fs::read_to_string(dir.join("daemon.token"))?;
        assert_eq!(token.len(), 64);

        let mut headers = HeaderMap::new();
        assert!(!auth.verify_bearer(&headers));
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer wrong"),
        );
        assert!(!auth.verify_bearer(&headers));
        if let Ok(val) = HeaderValue::from_str(&format!("Bearer {token}")) {
            headers.insert(header::AUTHORIZATION, val);
        }
        assert!(auth.verify_bearer(&headers));

        let ticket = auth.issue_ws_ticket();
        assert_eq!(ticket.expires_in_secs, 30);
        assert!(auth.consume_ws_ticket(Some(&ticket.ticket)));
        assert!(!auth.consume_ws_ticket(Some(&ticket.ticket)));
        assert!(!auth.consume_ws_ticket(Some(&token)));

        // 短 TTL 票据过期后不可被消费。
        let short = auth.issue_ws_ticket_for(Duration::from_millis(20));
        std::thread::sleep(Duration::from_millis(40));
        assert!(!auth.consume_ws_ticket(Some(&short.ticket)));

        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
