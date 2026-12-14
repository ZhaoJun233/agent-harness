use super::{Personal, permissions::protect, time};
use lockbay_core::ManualText;
use lockbay_store::memory::{Failure, Memory};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path, sync::MutexGuard};

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct NewRecord {
    pub text: String,
}
impl NewRecord {
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.trim_ascii_start().first() != Some(&b'{') {
            return None;
        }
        serde_json::from_slice(bytes).ok()
    }
}
#[derive(Serialize, JsonSchema)]
struct Provenance {
    source: &'static str,
    created_at: String,
}
#[derive(Serialize, JsonSchema)]
pub struct Record {
    pub id: String,
    pub text: String,
    provenance: Provenance,
    state: &'static str,
}
#[derive(Serialize, JsonSchema)]
pub struct Deleted {
    id: String,
    deleted: bool,
}
#[derive(Serialize, JsonSchema)]
pub struct Page {
    pub records: Vec<Record>,
    pub next_after: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum MemoryError {
    #[error("Memory disabled")]
    Disabled,
    #[error("Invalid memory request")]
    Invalid,
    #[error("Memory record not found")]
    Missing,
    #[error("Memory unavailable")]
    Internal,
    #[error("Memory busy")]
    Busy,
}
impl From<Failure> for MemoryError {
    fn from(error: Failure) -> Self {
        match error {
            Failure::Busy => Self::Busy,
            Failure::Internal => Self::Internal,
        }
    }
}
fn private_file(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    let unsafe_path = io::Error::other("Unsafe memory file");
    if !meta.is_file() {
        return Err(unsafe_path);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(unsafe_path);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        if meta.file_attributes() & 0x400 != 0 {
            return Err(unsafe_path);
        }
        let file = fs::File::open(path)?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
        {
            return Err(unsafe_path);
        }
    }
    protect(path, false)
}

pub(super) fn open(root: &Path) -> io::Result<Memory> {
    let path = private_database(root, "memory.db")?;
    Memory::open(&path).map_err(|_| io::Error::other("Unable to open private memory database"))
}

pub(crate) fn private_database(root: &Path, name: &str) -> io::Result<std::path::PathBuf> {
    if root.file_name().is_none() || root.parent().is_none() {
        return Err(io::Error::other("Dedicated memory directory required"));
    }
    let resolved = dunce::canonicalize(root)?;
    let root = resolved.as_path();
    protect(root, true)?;
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let file = root.join(format!("{name}{suffix}"));
        match private_file(&file) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if suffix.is_empty() {
                    fs::File::create_new(&file)?;
                    private_file(&file)?;
                }
            }
            result => result?,
        }
    }
    Ok(root.join(name))
}

fn record(id: i64, text: String, created_at: String) -> Record {
    Record {
        id: id.to_string(),
        text,
        provenance: Provenance {
            source: "manual",
            created_at,
        },
        state: "ACTIVE",
    }
}
fn number(raw: &str) -> Result<i64, MemoryError> {
    raw.parse::<i64>()
        .ok()
        .filter(|value| *value > 0 && value.to_string() == raw)
        .ok_or(MemoryError::Invalid)
}
impl Personal {
    fn database(&self) -> Result<MutexGuard<'_, Memory>, MemoryError> {
        self.memory
            .as_ref()
            .ok_or(MemoryError::Disabled)?
            .lock()
            .map_err(|_| MemoryError::Internal)
    }
    pub fn create(&self, input: NewRecord) -> Result<Record, MemoryError> {
        let limit = self.settings.memory_limit.ok_or(MemoryError::Disabled)?;
        let text = ManualText::admit("manual", &input.text, limit).ok_or(MemoryError::Invalid)?;
        let created = time(chrono::Utc::now());
        let id = self.database()?.insert(&text, &created)?;
        Ok(record(id, text.text().to_string(), created))
    }
    pub fn records(&self, after: Option<&str>, limit: u8) -> Result<Page, MemoryError> {
        let db = self.database()?;
        let after = after.map(number).transpose()?.unwrap_or(0);
        if !(1..=50).contains(&limit) {
            return Err(MemoryError::Invalid);
        }
        let mut rows = db.list(after, limit + 1)?;
        let more = rows.len() > usize::from(limit);
        rows.truncate(limit.into());
        let next_after = rows.last().filter(|_| more).map(|row| row.id.to_string());
        let mut records = Vec::new();
        for row in rows {
            if ManualText::admit("manual", &row.text, 2048).is_none()
                || chrono::DateTime::parse_from_rfc3339(&row.created).is_err()
            {
                return Err(MemoryError::Internal);
            }
            records.push(record(row.id, row.text, row.created));
        }
        Ok(Page {
            records,
            next_after,
        })
    }
    pub fn delete(&self, id: &str) -> Result<Deleted, MemoryError> {
        if !self.database()?.delete(number(id)?)? {
            return Err(MemoryError::Missing);
        }
        Ok(Deleted {
            id: id.into(),
            deleted: true,
        })
    }
}
