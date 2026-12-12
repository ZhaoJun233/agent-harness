use lockbay_core::ManualText;
use rusqlite::{Connection, OpenFlags, params};
use std::{io, path::Path};

pub struct Memory(Connection);
pub struct Row {
    pub id: i64,
    pub text: String,
    pub created: String,
}

pub enum Failure {
    Busy,
    Internal,
}
impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        if matches!(
            error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
        ) {
            Self::Busy
        } else {
            Self::Internal
        }
    }
}
impl Memory {
    pub fn open(path: &Path) -> Result<Self, crate::StoreError> {
        let mut conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if !(0..=1).contains(&version) {
            return Err(io::Error::other("Unsupported memory database").into());
        }
        let journal: String = conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
        if journal != "wal" {
            return Err(io::Error::other("WAL unavailable").into());
        }
        conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;")?;
        if version == 0 {
            let transaction = conn.transaction()?;
            transaction.execute_batch(
                "CREATE TABLE records(
                id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id>0),
                text TEXT NOT NULL CHECK(length(CAST(text AS BLOB)) BETWEEN 1 AND 2048),
                source TEXT NOT NULL CHECK(source='manual'),
                created TEXT NOT NULL CHECK(length(created)=20),
                state TEXT NOT NULL CHECK(state='ACTIVE')
            ) STRICT; PRAGMA user_version=1;",
            )?;
            transaction.commit()?;
        }
        conn.prepare("SELECT id,text,source,created,state FROM records LIMIT 0")?;
        Ok(Self(conn))
    }
    pub fn insert(&self, text: &ManualText<'_>, created: &str) -> Result<i64, Failure> {
        self.0.execute(
            "INSERT INTO records(text,source,created,state) VALUES (?1,'manual',?2,'ACTIVE')",
            params![text.text(), created],
        )?;
        Ok(self.0.last_insert_rowid())
    }
    pub fn list(&self, after: i64, count: u8) -> Result<Vec<Row>, Failure> {
        Ok(self.0.prepare("SELECT id,text,created FROM records WHERE id>?1 AND source='manual' AND state='ACTIVE' ORDER BY id LIMIT ?2")?.query_map(params![after,count],|row|Ok(Row{id:row.get(0)?,text:row.get(1)?,created:row.get(2)?}))?.collect::<rusqlite::Result<_>>()?)
    }
    pub fn delete(&self, id: i64) -> Result<bool, Failure> {
        Ok(self.0.execute("DELETE FROM records WHERE id=?1", [id])? == 1)
    }
}
