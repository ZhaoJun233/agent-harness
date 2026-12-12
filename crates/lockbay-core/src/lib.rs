#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

mod ansi;
mod design;
mod identity;
mod path;
mod personal;
pub use personal::{Budget, Daily, ManualText};
mod policy;
mod policy_parse;
mod policy_shell;
mod secret;
mod terminal_line;
mod terminal_policy;

pub use ansi::strip_ansi;
pub use design::{is_valid_design_note, is_valid_design_screenshot};
pub use identity::{InvalidId, SafeId, WorkspaceId};
pub use path::{
    ConfinedRelPath, PathError, content_etag, git_sensitive_name, private_env, sensitive_name,
};
pub use policy::is_catastrophic_command;
pub use secret::RedactedSecret;
pub use terminal_line::{Line, TerminalLine};
pub use terminal_policy::{CommandRisk, review_command};
