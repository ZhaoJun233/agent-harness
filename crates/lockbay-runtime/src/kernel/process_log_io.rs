use super::{ProcessLogLimits, TRUNCATED_MARKER, is_reparse};
use crate::artifacts::{ArtifactError as E, Result};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[rustfmt::skip]
#[derive(Clone, Copy, Debug)]
pub(super) struct AppendOutcome { pub rotated: bool }

#[rustfmt::skip]
fn is_transient(err: &io::Error) -> bool {
    #[cfg(windows)] { matches!(err.raw_os_error(), Some(5 | 32 | 33)) }
    #[cfg(not(windows))] { err.kind() == io::ErrorKind::Interrupted }
}

/// 短退避重试 Windows 并发共享冲突/访问拒绝（os error 5/32/33）。
#[rustfmt::skip]
pub(super) fn retry<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut attempt = 0u32;
    loop {
        match op() {
            Ok(value) => return Ok(value),
            Err(err) if attempt < 5 && is_transient(&err) => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(4 * u64::from(attempt)));
            }
            Err(err) => return Err(err),
        }
    }
}

#[rustfmt::skip]
fn share(opts: &mut OpenOptions) {
    #[cfg(windows)] { use std::os::windows::fs::OpenOptionsExt; opts.share_mode(0x1 | 0x2 | 0x4); }
    #[cfg(not(windows))] { let _ = opts; }
}

#[rustfmt::skip]
fn open_for_append(target: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).append(true).create(true);
    share(&mut opts);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600); }
    opts.open(target)
}

#[rustfmt::skip]
fn open_for_read(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    share(&mut opts);
    opts.open(path)
}

#[rustfmt::skip]
fn append_bytes(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = retry(|| open_for_append(target))?;
    file.write_all(bytes)
}

#[rustfmt::skip]
pub(super) fn is_disk_full(err: &io::Error) -> bool { matches!(err.raw_os_error(), Some(28 | 39 | 112)) }

#[rustfmt::skip]
fn write_atomic(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = target.parent().ok_or_else(|| io::Error::other("missing log directory"))?;
    let tmp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
    let result = (|| -> io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        share(&mut opts);
        #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600); }
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        retry(|| fs::rename(&tmp, target))
    })();
    if result.is_err() { let _ = retry(|| fs::remove_file(&tmp)); }
    result
}

#[rustfmt::skip]
pub(super) fn trim_with_marker(content: &str, cap: usize) -> String {
    if content.len() <= cap { return content.to_owned(); }
    let marker = if cap > TRUNCATED_MARKER.len() { TRUNCATED_MARKER } else { "" };
    let budget = cap.saturating_sub(marker.len());
    let mut start = content.len().saturating_sub(budget);
    while start < content.len() && !content.is_char_boundary(start) { start += 1; }
    format!("{marker}{}", &content[start..])
}

/// 常态仅追加写入；仅当将超过单文件上限时轮转到半容量（带截断标记），避免每行全量重写。
#[rustfmt::skip]
pub(super) fn append_or_rotate(target: &Path, data: &[u8], cap: usize) -> io::Result<AppendOutcome> {
    let existing = match retry(|| fs::symlink_metadata(target)) {
        Ok(meta) => {
            if meta.is_symlink() || is_reparse(&meta) || !meta.is_file() {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "unsafe process log path"));
            }
            usize::try_from(meta.len()).unwrap_or(usize::MAX)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => 0,
        Err(err) => return Err(err),
    };
    if existing.saturating_add(data.len()) <= cap {
        append_bytes(target, data)?;
        return Ok(AppendOutcome { rotated: false });
    }
    let old = match retry(|| fs::read(target)) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(err) => return Err(err),
    };
    let mut combined = String::from_utf8_lossy(&old).into_owned();
    if let Some(rest) = combined.strip_prefix(TRUNCATED_MARKER) { combined = rest.to_owned(); }
    combined.push_str(&String::from_utf8_lossy(data));
    let rotate_cap = if cap > 1 { cap / 2 } else { cap };
    let trimmed = trim_with_marker(&combined, rotate_cap);
    write_atomic(target, trimmed.as_bytes())?;
    Ok(AppendOutcome { rotated: true })
}

#[rustfmt::skip]
pub(super) fn read_target(path: &Path, limits: &ProcessLogLimits) -> Result<Option<(String, bool)>> {
    let meta = match retry(|| fs::symlink_metadata(path)) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(E::Io(err)),
        Ok(meta) => meta,
    };
    if meta.is_symlink() || is_reparse(&meta) || !meta.is_file() { return Err(E::Forbidden("unsafe process log path".into())); }
    if meta.modified().ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age > limits.ttl) {
        let _ = retry(|| fs::remove_file(path));
        return Ok(None);
    }
    let file_len = usize::try_from(meta.len()).unwrap_or(usize::MAX);
    let read_len = file_len.min(limits.read_limit_bytes);
    let offset = (file_len - read_len) as u64;
    let buf = retry(|| -> io::Result<Vec<u8>> {
        let mut file = open_for_read(path)?;
        if offset > 0 { file.seek(SeekFrom::Start(offset))?; }
        let mut out = Vec::with_capacity(read_len);
        file.take(read_len as u64).read_to_end(&mut out)?;
        Ok(out)
    }).map_err(E::Io)?;
    let skip = buf.iter().position(|byte| byte & 0xC0 != 0x80).unwrap_or(buf.len());
    let mut truncated = file_len > read_len;
    let mut content = String::from_utf8_lossy(&buf[skip..]).into_owned();
    if file_len <= read_len && let Some(rest) = content.strip_prefix(TRUNCATED_MARKER) { truncated = true; content = rest.to_owned(); }
    Ok(Some((super::super::redaction::redact_text(&content), truncated)))
}

#[rustfmt::skip]
pub(super) fn normalize_review(raw: &str) -> String { lockbay_core::strip_ansi(&raw.replace("\r\n", "\n").replace('\r', "\n")) }

#[rustfmt::skip]
fn read_dir_safe(dir: &Path) -> Result<Vec<fs::DirEntry>> {
    match retry(|| fs::read_dir(dir)) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(E::Io(err)),
        Ok(entries) => entries.map(|entry| entry.map_err(E::Io)).collect(),
    }
}

#[rustfmt::skip]
fn walk_logs(dir: &Path, out: &mut Vec<(PathBuf, SystemTime, u64)>) -> Result<()> {
    for entry in read_dir_safe(dir)? {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else { continue; };
        if kind.is_symlink() { continue; }
        if kind.is_dir() { walk_logs(&path, out)?; continue; }
        if path.extension().and_then(|ext| ext.to_str()) != Some("log") { continue; }
        if let Ok(meta) = retry(|| fs::symlink_metadata(&path)) && meta.is_file() && !meta.is_symlink() && !is_reparse(&meta) {
            out.push((path, meta.modified().unwrap_or(UNIX_EPOCH), meta.len()));
        }
    }
    Ok(())
}

#[rustfmt::skip]
pub(super) fn collect_logs(root: &Path) -> Result<Vec<(PathBuf, SystemTime, u64)>> {
    let mut out = Vec::new();
    walk_logs(root, &mut out)?;
    out.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    Ok(out)
}

#[rustfmt::skip]
fn evict_sorted(logs: &[(PathBuf, SystemTime, u64)], keep: Option<&Path>, cap: usize, mut total: u64) {
    if total <= cap as u64 { return; }
    for (path, _, len) in logs {
        if total <= cap as u64 { break; }
        if keep.is_some_and(|keep| keep == path.as_path()) { continue; }
        if retry(|| fs::remove_file(path)).is_ok() { total = total.saturating_sub(*len); }
    }
}

#[rustfmt::skip]
pub(super) fn evict_logs(dir: &Path, keep: Option<&Path>, cap: usize) -> Result<()> {
    let logs = collect_logs(dir)?;
    let total: u64 = logs.iter().map(|(_, _, len)| *len).sum();
    evict_sorted(&logs, keep, cap, total);
    Ok(())
}

#[rustfmt::skip]
pub(super) fn enforce_goal(dir: &Path, keep: Option<&Path>, limits: &ProcessLogLimits) -> Result<()> {
    evict_logs(dir, keep, limits.max_goal_bytes)
}

#[rustfmt::skip]
pub(super) fn enforce_global(root: &Path, keep: Option<&Path>, limits: &ProcessLogLimits, purge_expired: bool) -> Result<()> {
    let mut logs = collect_logs(root)?;
    let mut total = 0u64;
    if purge_expired {
        let now = SystemTime::now();
        logs.retain(|(path, modified, len)| {
            if now.duration_since(*modified).is_ok_and(|age| age > limits.ttl) {
                let _ = retry(|| fs::remove_file(path));
                false
            } else {
                total = total.saturating_add(*len);
                true
            }
        });
    } else {
        total = logs.iter().map(|(_, _, len)| *len).sum();
    }
    evict_sorted(&logs, keep, limits.max_total_bytes, total);
    Ok(())
}
