use rusqlite::{Connection, OpenFlags, params};
use std::{path::Path, time::Duration};

pub(super) const WEEK_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const SCHEMA: &str = "CREATE TABLE events(
    utc_ms INTEGER NOT NULL CHECK(utc_ms >= 0),
    event_id BLOB PRIMARY KEY CHECK(length(event_id)=16),
    correlation_id BLOB NOT NULL CHECK(length(correlation_id)=16),
    action TEXT NOT NULL CHECK(action IN ('git_config_override','git_push','destructive_git',
        'shell_context','privilege_escalation','shell_execution','encoded_command',
        'network_transfer','unparseable_command','outside_workspace','stop')),
    result TEXT NOT NULL CHECK(result IN ('pending','approved','denied','reused','stopped')),
    reason_code TEXT NOT NULL CHECK(reason_code IN ('requested','decision','cancelled',
        'inactive','worker','hook','kill','drain')),
    reuse_scope TEXT NOT NULL CHECK(reuse_scope IN ('none','task'))
) STRICT, WITHOUT ROWID;
CREATE INDEX events_expiry ON events(utc_ms);
PRAGMA user_version=1;";

pub enum Outcome {
    Requested,
    Approved { similar: bool },
    Denied,
    Cancelled,
    Inactive,
    WorkerReuse,
    HookReuse,
    Kill,
    Drain,
}

impl Outcome {
    fn codes(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Requested => ("pending", "requested", "none"),
            Self::Approved { similar } => (
                "approved",
                "decision",
                if similar { "task" } else { "none" },
            ),
            Self::Denied => ("denied", "decision", "none"),
            Self::Cancelled => ("denied", "cancelled", "none"),
            Self::Inactive => ("denied", "inactive", "none"),
            Self::WorkerReuse => ("reused", "worker", "task"),
            Self::HookReuse => ("reused", "hook", "task"),
            Self::Kill => ("stopped", "kill", "none"),
            Self::Drain => ("stopped", "drain", "none"),
        }
    }
}

pub struct Event<'a> {
    pub id: [u8; 16],
    pub correlation: [u8; 16],
    pub action: &'a str,
    pub outcome: Outcome,
}

pub fn record(path: &Path, now: i64, event: Option<Event<'_>>) -> Result<(), crate::StoreError> {
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    // Allow brief read snapshots (e.g. online DELETE-journal backup) to finish without dropping events,
    // while still failing closed promptly if another writer holds the database lock.
    db.busy_timeout(Duration::from_millis(500))?;
    db.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;",
    )?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    match tx.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? {
        0 => tx.execute_batch(SCHEMA)?,
        1 => (),
        _ => return Err(std::io::Error::other("Unsupported audit database").into()),
    }
    tx.execute(
        "DELETE FROM events WHERE utc_ms <= ?1",
        [now.saturating_sub(WEEK_MS)],
    )?;
    if let Some(event) = event {
        let (result, reason, scope) = event.outcome.codes();
        let written = tx.execute(
            "INSERT INTO events(utc_ms,event_id,correlation_id,action,result,reason_code,reuse_scope)
            VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![now, event.id, event.correlation, event.action, result, reason, scope],
        )?;
        if written != 1 {
            return Err(std::io::Error::other("Missing audit event").into());
        }
    }
    tx.commit()?;
    Ok(())
}
