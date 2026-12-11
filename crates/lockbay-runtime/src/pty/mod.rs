#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub(crate) use unix::Process;
#[cfg(unix)]
pub(crate) use unix::host;
#[cfg(windows)]
mod windows;
use std::{collections::BTreeMap, ffi::OsString, fs::File, path::PathBuf};
#[cfg(windows)]
pub(crate) use windows::Process;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Size {
    pub cols: u16,
    pub rows: u16,
}
impl Default for Size {
    fn default() -> Self {
        Self {
            cols: 120,
            rows: 24,
        }
    }
}

pub(crate) struct Launch {
    pub exe: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: BTreeMap<OsString, OsString>,
    #[cfg(windows)]
    pub shell_line: Option<String>,
}
pub(crate) struct Spawned {
    pub process: Process,
    pub output: File,
    pub input: File,
}
