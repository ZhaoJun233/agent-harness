use std::{
    io,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tempfile::TempDir;
pub(super) struct Profile {
    dir: Option<TempDir>,
    identity: same_file::Handle,
    path: PathBuf,
}
impl Profile {
    pub(super) fn create() -> io::Result<Self> {
        let dir = tempfile::Builder::new().prefix("lockbay-cdp-").tempdir()?;
        let path = dir.path().to_owned();
        let identity = same_file::Handle::from_path(&path)?;
        Ok(Self {
            dir: Some(dir),
            identity,
            path,
        })
    }
    pub(super) fn path(&self) -> &Path {
        &self.path
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let Some(dir) = self.dir.take() else { return };
        let path = dir.keep();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            // Never follow a replacement directory during a transient Windows sharing violation.
            if !same_file::Handle::from_path(&path).is_ok_and(|h| h == self.identity) {
                break;
            }
            match std::fs::remove_dir_all(&path) {
                Ok(()) => break,
                Err(e)
                    if cfg!(windows)
                        && matches!(e.raw_os_error(), Some(5 | 32 | 33 | 145))
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(25))
                }
                Err(_) => break,
            }
        }
    }
}
