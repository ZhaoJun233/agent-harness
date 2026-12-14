use axum::http::{HeaderMap, header};
use lockbay_core::RedactedSecret;
use lockbay_runtime::personal::write_restricted_token;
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

impl std::fmt::Debug for WsTicket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WsTicket")
            .field("ticket", &"<redacted>")
            .field("expires_in_secs", &self.expires_in_secs)
            .finish()
    }
}

#[derive(Clone)]
pub(super) struct AuthState {
    inner: Arc<BearerAuth>,
    meter: Option<RedactedSecret<[u8; 64]>>,
    pub(super) managed: Option<Arc<Mutex<crate::metering::Phase>>>,
}

struct BearerAuth {
    token: RedactedSecret<String>,
    tickets: Mutex<HashMap<String, Instant>>,
}

impl AuthState {
    /// 初始化控制面鉴权：默认生成 64 位十六进制随机令牌（244-bit 有效熵）并受限落盘到 `<data_dir>/daemon.token`。
    pub(super) fn init(data_dir: &Path) -> io::Result<Self> {
        let raw = random_secret_hex();
        write_restricted_token(data_dir, &raw)?;
        Ok(Self {
            meter: None,
            managed: None,
            inner: Arc::new(BearerAuth {
                token: RedactedSecret::new(raw),
                tickets: Mutex::new(HashMap::new()),
            }),
        })
    }

    pub(super) fn meter_key(mut self, enabled: bool, managed: bool) -> io::Result<Self> {
        use std::io::Read;
        if enabled {
            let mut key = [0; 64];
            io::stdin().lock().read_exact(&mut key)?;
            if !key.iter().all(u8::is_ascii_hexdigit) || self.inner.token.matches_bytes(&key) {
                return Err(io::Error::other("Invalid gateway credential"));
            }
            self.meter = Some(RedactedSecret::new(key));
            if managed {
                self.managed = Some(Arc::new(Mutex::new(crate::metering::Phase::Starting)));
            }
        }
        Ok(self)
    }

    pub(super) fn verify_meter(&self, headers: &HeaderMap) -> bool {
        let mut values = headers.get_all(header::AUTHORIZATION).iter();
        let Some(candidate) = values
            .next()
            .and_then(|value| value.as_bytes().strip_prefix(b"Bearer "))
        else {
            return false;
        };
        values.next().is_none()
            && self
                .meter
                .as_ref()
                .is_some_and(|key| key.matches_bytes(candidate))
    }

    pub(super) fn verify_bearer(&self, headers: &HeaderMap) -> bool {
        let Some(raw) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        else {
            return false;
        };
        let Some(candidate) = raw.strip_prefix("Bearer ").map(str::trim) else {
            return false;
        };
        !candidate.is_empty() && self.inner.token.matches_bytes(candidate.as_bytes())
    }

    /// 签发短时单次 WebSocket 票据，禁止将长效 daemon.token 拼入 WS URL Query。
    pub(super) fn issue_ws_ticket(&self) -> WsTicket {
        self.issue_ws_ticket_for(WS_TICKET_TTL)
    }

    fn issue_ws_ticket_for(&self, ttl: Duration) -> WsTicket {
        let now = Instant::now();
        let ticket = random_secret_hex();
        if let Ok(mut guard) = self.inner.tickets.lock() {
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
        let Some(key) = candidate.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        let now = Instant::now();
        let Ok(mut guard) = self.inner.tickets.lock() else {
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
        let auth = AuthState::init(&dir)?;
        assert!(!auth.consume_ws_ticket(None));
        assert!(!auth.consume_ws_ticket(Some("  ")));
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
        let debug_repr = format!("{ticket:?}");
        assert!(debug_repr.contains("<redacted>"));
        assert!(!debug_repr.contains(&ticket.ticket));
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
