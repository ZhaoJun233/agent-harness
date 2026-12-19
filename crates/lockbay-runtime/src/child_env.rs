use std::{collections::BTreeMap, ffi::OsString};

// Inherit by function, never by guessing every provider's credential spelling.
fn allowed(key: &str) -> bool {
    matches!(
        key.to_ascii_uppercase().as_str(),
        "PATH"
            | "PATHEXT"
            | "SYSTEMROOT"
            | "WINDIR"
            | "SYSTEMDRIVE"
            | "COMSPEC"
            | "PROGRAMDATA"
            | "PROGRAMFILES"
            | "PROGRAMFILES(X86)"
            | "PROGRAMW6432"
            | "COMMONPROGRAMFILES"
            | "COMMONPROGRAMFILES(X86)"
            | "PROCESSOR_ARCHITECTURE"
            | "NUMBER_OF_PROCESSORS"
            | "OS"
            | "USERPROFILE"
            | "USERNAME"
            | "USER"
            | "HOMEDRIVE"
            | "HOMEPATH"
            | "HOME"
            | "APPDATA"
            | "LOCALAPPDATA"
            | "TEMP"
            | "TMP"
            | "TMPDIR"
            | "LANG"
            | "LANGUAGE"
            | "LC_ALL"
            | "LC_CTYPE"
            | "LC_MESSAGES"
            | "TZ"
            | "TERM"
            | "COLORTERM"
            | "NO_COLOR"
            | "SHELL"
            | "XDG_CONFIG_HOME"
            | "XDG_DATA_HOME"
            | "XDG_CACHE_HOME"
            | "XDG_RUNTIME_DIR"
            | "VIRTUAL_ENV"
            | "PYTHONPATH"
            | "PYTHONUTF8"
            | "PYTHONIOENCODING"
            | "CARGO_HOME"
            | "RUSTUP_HOME"
            | "CARGO_NET_OFFLINE"
            | "UV_OFFLINE"
            | "NPM_CONFIG_OFFLINE"
            | "PNPM_CONFIG_OFFLINE"
            | "COREPACK_ENABLE_NETWORK"
            | "GIT_ALLOW_PROTOCOL"
            | "GIT_TERMINAL_PROMPT"
    )
}

pub(crate) fn inherited() -> BTreeMap<OsString, OsString> {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut env: BTreeMap<OsString, OsString> = std::env::vars_os()
        .filter(|(k, _)| k.to_str().is_some_and(allowed))
        .collect();
    // Windows: never search the current working directory before PATH.
    #[cfg(windows)]
    env.insert(
        OsString::from("NoDefaultCurrentDirectoryInExePath"),
        OsString::from("1"),
    );
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excludes_control_provider_and_unknown_credentials() {
        for key in [
            "LOCKBAY_TOKEN",
            "HARNESS_METER_KEY",
            "lockbay_gateway_bootstrap",
            "LOCKBAY_TASK_ID",
            "lockbay_api_url",
            "HARNESS_API_URL",
            "harness_workspace_id",
            "CLAUDECODE",
            "ANTHROPIC_AUTH_TOKEN",
            "OPENAI_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "SSH_AUTH_SOCK",
            "GIT_ASKPASS",
            "GIT_CONFIG_VALUE_0",
            "NPM_TOKEN",
            "DATABASE_URL",
            "https_proxy",
            "Cookie",
            "PrivateValue",
            "Path_EXTRA",
        ] {
            assert!(!allowed(key), "{key}");
        }
        for key in [
            "Path",
            "SystemRoot",
            "TEMP",
            "HOME",
            "LANG",
            "PYTHONPATH",
            "GIT_ALLOW_PROTOCOL",
        ] {
            assert!(allowed(key), "{key}");
        }
    }
}
