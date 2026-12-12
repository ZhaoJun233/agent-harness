use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, Write},
    path::Path,
};

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Sql(#[from] rusqlite::Error),
    #[error(transparent)]
    Data(#[from] serde_json::Error),
    #[error("cannot acquire daemon.lock: {0}")]
    Lock(#[from] fs::TryLockError),
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct SavedRoots {
    pub open_roots: Vec<String>,
    pub active_root: Option<String>,
    #[serde(default)]
    pub recent: Vec<String>,
}

pub struct RegistryDisk {
    connection: Connection,
    _lock: File,
}

impl RegistryDisk {
    pub fn open(data: &Path) -> Result<Self, StoreError> {
        fs::create_dir_all(data)?;
        let mut lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data.join("daemon.lock"))?;
        lock.try_lock()?;
        // 写入当前进程 PID 便于定位占用单实例锁的常驻守护进程。
        let _ = lock.set_len(0);
        let _ = writeln!(lock, "{}", std::process::id());
        let _ = lock.flush();
        let connection = Connection::open(data.join("registry.db"))?;
        connection.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS registry (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);")?;
        Ok(Self {
            connection,
            _lock: lock,
        })
    }

    pub fn load(&self, legacy_dir: Option<&Path>) -> Result<SavedRoots, StoreError> {
        let row: Option<String> = self
            .connection
            .query_row("SELECT state FROM registry WHERE id=1", [], |r| r.get(0))
            .optional()?;
        if let Some(json) = row {
            return Ok(serde_json::from_str(&json)?);
        }
        let mut roots = SavedRoots::default();
        if let Some(dir) = legacy_dir {
            roots = legacy_json(&dir.join("open_workspaces.json"))?;
            roots.recent = legacy_json(&dir.join("recent_workspaces.json"))?;
        }
        Ok(roots)
    }

    pub fn save(&self, roots: &SavedRoots) -> Result<(), StoreError> {
        self.connection.execute("INSERT INTO registry(id,state) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET state=excluded.state", [serde_json::to_string(roots)?])?;
        Ok(())
    }
}

fn legacy_json<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T, StoreError> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(T::default()),
        Err(err) => Err(err.into()),
    }
}
