mod browser;
mod directories;
mod executables;
mod ports;
mod presets;
mod wire;

pub use browser::cdp_status;
pub use directories::browse;
pub use ports::preview_ports;
pub use presets::cli_presets;
pub use wire::{Browse, BrowserStatus, DirectoryEntry, LocalPort, PortList, Preset};

pub(crate) fn find_executable(name: &str) -> Option<std::path::PathBuf> {
    executables::SearchPath::from_host().cli(name)
}
