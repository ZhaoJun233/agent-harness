use crate::personal::private_database;
use lockbay_store::audit::{Event, Outcome, record};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct Audit(Arc<Mutex<Directory>>);

enum Directory {
    Persistent(PathBuf),
    Temporary(Option<tempfile::TempDir>),
}

impl Default for Audit {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Directory::Temporary(None))))
    }
}

impl Audit {
    pub(crate) fn open(root: &Path) -> Self {
        let audit = Self(Arc::new(Mutex::new(Directory::Persistent(root.into()))));
        audit.prune();
        audit
    }

    pub(crate) fn prune(&self) {
        self.write(None);
    }

    pub(crate) fn emit(&self, correlation: Uuid, action: &str, outcome: Outcome) -> bool {
        self.write(Some(Event {
            id: Uuid::new_v4().into_bytes(),
            correlation: correlation.into_bytes(),
            action,
            outcome,
        }))
    }

    fn write(&self, event: Option<Event<'_>>) -> bool {
        let action = event.as_ref().map_or("prune", |e| e.action);
        let written = self.0.lock().is_ok_and(|mut dir| {
            let root = match &mut *dir {
                Directory::Persistent(root) => root.as_path(),
                Directory::Temporary(temp) => {
                    if temp.is_none() {
                        *temp = tempfile::tempdir().ok();
                    }
                    let Some(temp) = temp else { return false };
                    temp.path()
                }
            };
            private_database(root, "audit.db").is_ok_and(|path| {
                record(&path, chrono::Utc::now().timestamp_millis(), event).is_ok()
            })
        });
        if !written {
            tracing::error!(action, "audit write unavailable; authorization blocked");
            let _ = writeln!(
                std::io::stderr().lock(),
                "lockbay: audit unavailable; authorization requires a successful audit write"
            );
        }
        written
    }
}
