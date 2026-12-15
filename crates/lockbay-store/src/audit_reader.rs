use crate::audit::WEEK_MS;
use rusqlite::{Connection, Error, ErrorCode, OpenFlags, Row, params};
use std::{fs, io, path::Path, time::Duration};

const ACTIONS: &[&str] = &[
    "git_config_override",
    "git_push",
    "destructive_git",
    "shell_context",
    "privilege_escalation",
    "shell_execution",
    "encoded_command",
    "network_transfer",
    "unparseable_command",
    "outside_workspace",
    "stop",
];
const RESULTS: &[&str] = &["pending", "approved", "denied", "reused", "stopped"];
const REASONS: &[&str] = &[
    "requested",
    "decision",
    "cancelled",
    "inactive",
    "worker",
    "hook",
    "kill",
    "drain",
];
const COLUMNS: &[(&str, &str)] = &[
    ("utc_ms", "INTEGER"),
    ("event_id", "BLOB"),
    ("correlation_id", "BLOB"),
    ("action", "TEXT"),
    ("result", "TEXT"),
    ("reason_code", "TEXT"),
    ("reuse_scope", "TEXT"),
];

#[derive(Debug, PartialEq, Eq)]
pub enum ReadError {
    Invalid,
    Busy,
    Unavailable,
}
impl From<Error> for ReadError {
    fn from(e: Error) -> Self {
        match e.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::Busy,
            _ => Self::Unavailable,
        }
    }
}

#[derive(Default)]
pub struct Filter {
    pub before: Option<(i64, [u8; 16])>,
    pub limit: Option<u16>,
    pub action: Option<String>,
    pub result: Option<String>,
    pub correlation_id: Option<[u8; 16]>,
}

#[derive(Debug)]
pub struct Entry {
    pub utc_ms: i64,
    pub event_id: [u8; 16],
    pub correlation_id: [u8; 16],
    pub action: String,
    pub result: String,
    pub reason_code: String,
    pub reuse_scope: String,
}

fn validate(db: &Connection) -> Result<(), ReadError> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let strict: bool = db.query_row("SELECT type='table' AND wr=1 AND strict=1 FROM pragma_table_list WHERE schema='main' AND name='events'",[],|r|r.get(0))?;
    if version != 1 || !strict {
        return Err(ReadError::Unavailable);
    }
    let mut stmt = db.prepare("PRAGMA main.table_xinfo(events)")?;
    let mut rows = stmt.query([])?;
    for &(name, ty) in COLUMNS {
        let r = rows.next()?.ok_or(ReadError::Unavailable)?;
        if r.get::<_, String>(1)? != name
            || r.get::<_, String>(2)? != ty
            || r.get::<_, i64>(3)? != 1
            || r.get::<_, i64>(5)? != i64::from(name == "event_id")
            || r.get::<_, i64>(6)? != 0
        {
            return Err(ReadError::Unavailable);
        }
    }
    if rows.next()?.is_some() {
        return Err(ReadError::Unavailable);
    }
    Ok(())
}

fn entry(row: &Row<'_>) -> Result<Entry, ReadError> {
    let e = Entry {
        utc_ms: row.get(0)?,
        event_id: row.get(1)?,
        correlation_id: row.get(2)?,
        action: row.get(3)?,
        result: row.get(4)?,
        reason_code: row.get(5)?,
        reuse_scope: row.get(6)?,
    };
    if !ACTIONS.contains(&e.action.as_str())
        || !RESULTS.contains(&e.result.as_str())
        || !REASONS.contains(&e.reason_code.as_str())
        || !matches!(e.reuse_scope.as_str(), "none" | "task")
    {
        return Err(ReadError::Unavailable);
    }
    Ok(e)
}

fn regular(path: &Path) -> Result<bool, ReadError> {
    let m = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(ReadError::Unavailable),
    };
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(&m) & 0x400 != 0 {
        return Err(ReadError::Unavailable);
    }
    if !m.is_file() {
        return Err(ReadError::Unavailable);
    }
    Ok(true)
}

/// None means no database; never create, migrate or prune on this path.
pub fn read(root: &Path, now: i64, f: Filter) -> Result<Option<Vec<Entry>>, ReadError> {
    let limit = f.limit.unwrap_or(50);
    if !(1..=200).contains(&limit)
        || f.before.is_some_and(|(ms, _)| ms < 0)
        || f.action.as_deref().is_some_and(|v| !ACTIONS.contains(&v))
        || f.result.as_deref().is_some_and(|v| !RESULTS.contains(&v))
    {
        return Err(ReadError::Invalid);
    }
    let path = root.join("audit.db");
    if !regular(&path)? {
        return Ok(None);
    }
    for name in ["audit.db-journal", "audit.db-wal", "audit.db-shm"] {
        regular(&root.join(name))?;
    }
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::from_millis(500))?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    let tx = db.transaction()?;
    validate(&tx)?;
    let mut stmt=tx.prepare("SELECT utc_ms,event_id,correlation_id,action,result,reason_code,reuse_scope FROM main.events
        WHERE utc_ms > ?1 AND utc_ms <= ?2 AND (?3 IS NULL OR (utc_ms,event_id)<(?3,?4))
        AND (?5 IS NULL OR action=?5) AND (?6 IS NULL OR result=?6) AND (?7 IS NULL OR correlation_id=?7)
        ORDER BY utc_ms DESC,event_id DESC LIMIT ?8")?;
    let mut rows = stmt.query(params![
        now.saturating_sub(WEEK_MS),
        now,
        f.before.map(|p| p.0),
        f.before.map(|p| p.1),
        f.action,
        f.result,
        f.correlation_id,
        limit
    ])?;
    let mut events = Vec::new();
    while let Some(row) = rows.next()? {
        events.push(entry(row)?);
    }
    Ok(Some(events))
}
