use serde::Serialize;
use std::{
    backtrace::Backtrace,
    cell::Cell,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    panic::PanicHookInfo,
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_MESSAGE_BYTES: usize = 1024;
const MAX_BACKTRACE_BYTES: usize = 16 * 1024;

thread_local! {
    static IN_HOOK: Cell<bool> = const { Cell::new(false) };
}

struct HookGuard;
impl Drop for HookGuard {
    fn drop(&mut self) {
        IN_HOOK.with(|flag| flag.set(false));
    }
}

#[derive(Serialize)]
struct PanicNotice {
    code: &'static str,
    app: &'static str,
    report_written: bool,
}

fn is_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}

fn try_open_existing_log(data_dir: &Path) -> Option<File> {
    let logs_dir = data_dir.join("logs");
    let dir_meta = fs::symlink_metadata(&logs_dir).ok()?;
    if dir_meta.is_symlink() || is_reparse_point(&dir_meta) || !dir_meta.is_dir() {
        return None;
    }
    let crash_path = logs_dir.join("cli-crash.log");
    let existing = match fs::symlink_metadata(&crash_path) {
        Ok(meta) => {
            if meta.is_symlink() || is_reparse_point(&meta) || !meta.is_file() {
                return None;
            }
            true
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => false,
        Err(_) => return None,
    };
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = if existing {
        opts.append(true).open(&crash_path).ok()?
    } else {
        opts.write(true).create_new(true).open(&crash_path).ok()?
    };
    let meta = file.metadata().ok()?;
    if !meta.is_file() || is_reparse_point(&meta) {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    Some(file)
}

fn sanitize(raw: &str, max_bytes: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_bytes));
    for ch in raw.chars() {
        let mapped =
            if ch.is_control() || matches!(ch, '\r' | '\n' | '\t' | '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                ch
            };
        if out.len() + mapped.len_utf8() > max_bytes {
            break;
        }
        out.push(mapped);
    }
    out
}

fn handle_panic(handle: Option<&Mutex<File>>, info: &PanicHookInfo<'_>, stderr: &mut dyn Write) {
    if IN_HOOK.with(|flag| flag.replace(true)) {
        return;
    }
    let _guard = HookGuard;
    let unix_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let loc = info.location().map_or_else(
        || "unknown".to_owned(),
        |l| format!("{}:{}:{}", sanitize(l.file(), 256), l.line(), l.column()),
    );
    let raw_msg = info
        .payload()
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
        .unwrap_or("non-string panic payload");
    let msg = sanitize(raw_msg, MAX_MESSAGE_BYTES);
    let raw_bt = Backtrace::force_capture().to_string();
    let mut bt_end = raw_bt.len().min(MAX_BACKTRACE_BYTES);
    while bt_end > 0 && !raw_bt.is_char_boundary(bt_end) {
        bt_end -= 1;
    }
    let report = format!(
        "=== cli crash report ===\nunix_secs: {unix_secs}\nlocation: {loc}\nmessage: {msg}\nbacktrace:\n{}\n",
        &raw_bt[..bt_end]
    );
    let written = handle
        .and_then(|mutex| mutex.try_lock().ok())
        .is_some_and(|mut file| {
            file.write_all(report.as_bytes())
                .and_then(|_| file.flush())
                .is_ok()
        });
    let notice = PanicNotice {
        code: "INTERNAL_ERROR",
        app: "lockbay",
        report_written: written,
    };
    if let Ok(line) = serde_json::to_string(&notice) {
        let _ = writeln!(stderr, "{line}");
    }
}

/// 安装 CLI 脱敏 panic 钩子：绝不写 stdout，仅在 logs/ 已存在时尝试写入 cli-crash.log。
pub(crate) fn install(data_dir: Option<&Path>) {
    let handle = data_dir.and_then(try_open_existing_log).map(Mutex::new);
    std::panic::set_hook(Box::new(move |info| {
        handle_panic(handle.as_ref(), info, &mut io::stderr().lock());
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn does_not_create_missing_logs_directory() {
        let root =
            std::env::temp_dir().join(format!("lockbay-cli-nologs-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        assert!(try_open_existing_log(&root).is_none());
        assert!(!root.exists());
    }

    #[test]
    fn writes_redacted_json_to_stderr_and_report_when_logs_exist() -> io::Result<()> {
        let root =
            std::env::temp_dir().join(format!("lockbay-cli-hook-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("logs"))?;

        let handle = try_open_existing_log(&root).map(Mutex::new);
        assert!(handle.is_some());

        type PanicHook = Box<dyn Fn(&PanicHookInfo<'_>) + Sync + Send + 'static>;
        struct Restore(Option<PanicHook>);
        impl Drop for Restore {
            fn drop(&mut self) {
                if let Some(prev) = self.0.take() {
                    std::panic::set_hook(prev);
                }
            }
        }
        let _restore = Restore(Some(std::panic::take_hook()));
        let err_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let err_clone = Arc::clone(&err_buf);
        std::panic::set_hook(Box::new(move |info| {
            if let Ok(mut buf) = err_clone.lock() {
                handle_panic(handle.as_ref(), info, &mut *buf);
            }
        }));

        let res = std::panic::catch_unwind(|| {
            panic!("LOCKBAY_TOKEN=super_secret_cli_token_999");
        });
        assert!(res.is_err());
        drop(_restore);

        let stderr_str =
            String::from_utf8_lossy(&err_buf.lock().unwrap_or_else(|e| e.into_inner()))
                .into_owned();
        let parsed: serde_json::Value = serde_json::from_str(stderr_str.trim())
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        assert_eq!(parsed["code"], "INTERNAL_ERROR");
        assert_eq!(parsed["app"], "lockbay");
        assert_eq!(parsed["report_written"], true);
        assert!(!stderr_str.contains("super_secret_cli_token_999"));

        let crash_text = fs::read_to_string(root.join("logs").join("cli-crash.log"))?;
        assert!(crash_text.contains("=== cli crash report ==="));
        let _ = fs::remove_dir_all(&root);
        Ok(())
    }
}
