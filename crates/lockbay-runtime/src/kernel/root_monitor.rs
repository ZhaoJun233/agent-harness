use super::{
    budget_tracker::ingest_stdout_usage,
    budget_tree::cascade_kill_goal,
    handoff::{MAX_AUTO_HANDOFFS, finalize_failed_root, perform_handoff},
    root_guard::RootConfig,
    service::KernelInner,
    transcript::{TranscriptFormat, parse_line},
};
use lockbay_core::ProcessId;
use lockbay_store::{Blackboard, NewTranscriptEvent};
use std::{
    io::{self, BufRead, BufReader, Read},
    process::{ChildStderr, ChildStdout},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

const MAX_STDOUT_LINE_BYTES: usize = 2 * 1024 * 1024;

pub(super) struct MonitorTarget {
    pub proc_id: ProcessId,
    pub generation: u32,
    pub cancel: Arc<AtomicBool>,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
}

/// 限制单行最大读取字节（2 MiB），超长无换行输出截断并安全丢弃尾段，避免内存暴涨。
pub(super) fn read_bounded_line<R: BufRead>(reader: &mut R, out: &mut String) -> io::Result<usize> {
    out.clear();
    let mut buf = Vec::new();
    let n = reader
        .by_ref()
        .take((MAX_STDOUT_LINE_BYTES + 1) as u64)
        .read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(0);
    }
    if buf.len() > MAX_STDOUT_LINE_BYTES {
        buf.truncate(MAX_STDOUT_LINE_BYTES);
        if !buf.ends_with(b"\n") {
            let mut drain = [0u8; 4096];
            loop {
                let avail = reader.fill_buf()?;
                if avail.is_empty() {
                    break;
                }
                if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
                    reader.consume(pos + 1);
                    break;
                }
                let consume = avail.len().min(drain.len());
                drain[..consume].copy_from_slice(&avail[..consume]);
                reader.consume(consume);
            }
        }
    }
    out.push_str(&String::from_utf8_lossy(&buf));
    Ok(n)
}

pub(super) fn spawn_io_monitors(inner: &Arc<KernelInner>, cfg: &RootConfig, target: MonitorTarget) {
    let mut stderr = target.stderr;
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut buf) {
            if n == 0 {
                break;
            }
        }
    });
    let inner_ref = Arc::clone(inner);
    let cfg_clone = cfg.clone();
    thread::spawn(move || {
        let format = TranscriptFormat::from_preset(&cfg_clone.preset_id);
        let mut reader = BufReader::new(target.stdout);
        let mut line = String::new();
        loop {
            match read_bounded_line(&mut reader, &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    cfg_clone.terminals.push_process_output(
                        target.proc_id.as_safe_id(),
                        format!("{}\r\n", line.trim_end()),
                    );
                    if ingest_stdout_usage(
                        &cfg_clone.db_path,
                        &cfg_clone.goal_id,
                        &target.proc_id,
                        &line,
                    ) && Blackboard::new(&cfg_clone.db_path)
                        .and_then(|b| b.goal_usage(&cfg_clone.goal_id))
                        .is_ok_and(|u| u.exhausted())
                    {
                        cascade_kill_goal(
                            &inner_ref,
                            &cfg_clone.repo_root,
                            &cfg_clone.goal_id,
                            "Goal usage budget exhausted",
                        );
                        return;
                    }
                    let mut hit_threshold = false;
                    for item in parse_line(format, &line) {
                        if item
                            .context_pct
                            .is_some_and(|pct| pct >= cfg_clone.context_threshold_pct)
                        {
                            hit_threshold = true;
                        }
                        let _ = inner_ref.append_and_publish_transcript(
                            &cfg_clone.db_path,
                            &NewTranscriptEvent {
                                goal_id: cfg_clone.goal_id.clone(),
                                process_id: target.proc_id.clone(),
                                kind: item.kind,
                                payload_json: item.payload_json,
                            },
                        );
                    }
                    if hit_threshold && !target.cancel.load(Ordering::Acquire) {
                        let _ = perform_handoff(
                            &inner_ref,
                            &cfg_clone.goal_id,
                            &target.proc_id,
                            "context_threshold",
                        );
                        return;
                    }
                }
            }
        }
        if !target.cancel.load(Ordering::Acquire) {
            if target.generation < MAX_AUTO_HANDOFFS {
                let _ = perform_handoff(
                    &inner_ref,
                    &cfg_clone.goal_id,
                    &target.proc_id,
                    "unexpected_exit",
                );
            } else {
                let _ = finalize_failed_root(&inner_ref, &cfg_clone, &target.proc_id);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn read_bounded_line_truncates_oversized_line_and_advances_to_next() -> io::Result<()> {
        let mut raw = vec![b'a'; MAX_STDOUT_LINE_BYTES + 10_000];
        raw.push(b'\n');
        raw.extend_from_slice(b"next-line\n");
        let mut reader = BufReader::new(Cursor::new(raw));
        let mut line = String::new();
        let n1 = read_bounded_line(&mut reader, &mut line)?;
        assert!(n1 > MAX_STDOUT_LINE_BYTES);
        assert_eq!(line.len(), MAX_STDOUT_LINE_BYTES);
        let n2 = read_bounded_line(&mut reader, &mut line)?;
        assert_eq!(n2, b"next-line\n".len());
        assert_eq!(line, "next-line\n");
        Ok(())
    }
}
