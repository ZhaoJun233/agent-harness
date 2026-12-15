use super::AgentOsKernel;
pub use lockbay_store::audit_reader::ReadError as AuditReadError;
use lockbay_store::audit_reader::{self, Filter};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AuditQuery {
    pub before_utc_ms: Option<i64>,
    pub before_event_id: Option<String>,
    pub limit: Option<u16>,
    pub result: Option<String>,
    pub action: Option<String>,
    pub correlation_id: Option<String>,
}

#[derive(Serialize, JsonSchema)]
pub struct AuditPage {
    status: &'static str,
    events: Vec<AuditEvent>,
}
#[derive(Serialize, JsonSchema)]
struct AuditEvent {
    utc_ms: i64,
    event_id: String,
    correlation_id: String,
    action: String,
    result: String,
    reason_code: String,
    reuse_scope: String,
}
fn decode(id: String) -> Result<[u8; 16], AuditReadError> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AuditReadError::Invalid);
    }
    u128::from_str_radix(&id, 16)
        .map(u128::to_be_bytes)
        .map_err(|_| AuditReadError::Invalid)
}
fn encode(id: [u8; 16]) -> String {
    format!("{:032x}", u128::from_be_bytes(id))
}
impl AgentOsKernel {
    pub fn audit_page(&self, q: AuditQuery) -> Result<AuditPage, AuditReadError> {
        let before = match (q.before_utc_ms, q.before_event_id) {
            (Some(t), Some(id)) => Some((t, decode(id)?)),
            (None, None) => None,
            _ => return Err(AuditReadError::Invalid),
        };
        let f = Filter {
            before,
            limit: q.limit,
            result: q.result,
            action: q.action,
            correlation_id: q.correlation_id.map(decode).transpose()?,
        };
        let events = audit_reader::read(
            &self.inner.data_dir,
            chrono::Utc::now().timestamp_millis(),
            f,
        )?;
        Ok(AuditPage {
            status: if events.is_some() { "ok" } else { "missing" },
            events: events
                .unwrap_or_default()
                .into_iter()
                .map(|e| AuditEvent {
                    utc_ms: e.utc_ms,
                    event_id: encode(e.event_id),
                    correlation_id: encode(e.correlation_id),
                    action: e.action,
                    result: e.result,
                    reason_code: e.reason_code,
                    reuse_scope: e.reuse_scope,
                })
                .collect(),
        })
    }
}
