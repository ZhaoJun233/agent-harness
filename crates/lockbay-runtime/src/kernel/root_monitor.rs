use super::{
    handoff::{perform_handoff, reap_in_db},
    monitor_io::{LineControl, OutputContext, OutputPipeline, consume_safe_line},
    redaction::{self, StderrCapture, StderrSummary},
    root_guard::RootConfig,
    service::KernelInner,
};
use lockbay_core::{GoalId, ProcessId, ProcessState};
use lockbay_store::Blackboard;
use std::{
    io::{self, BufRead, BufReader, Read},
    panic::AssertUnwindSafe,
    process::{ChildStderr, ChildStdout},
    sync::{
        Arc, Mutex,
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
        let ends_newline = buf.last() == Some(&b'\n');
        buf.truncate(MAX_STDOUT_LINE_BYTES);
        if !ends_newline {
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

fn settle_root_panic(inner: &Arc<KernelInner>, cfg: &RootConfig, proc_id: &ProcessId) {
    inner.tokens.revoke_process(proc_id);
    inner.coord.forget_process(proc_id);
    let removed = {
        let mut roots = inner.roots.lock().unwrap_or_else(|e| e.into_inner());
        if roots
            .get(&cfg.goal_id)
            .is_some_and(|arc| arc.lock().is_ok_and(|r| r.process_id == *proc_id))
        {
            roots.remove(&cfg.goal_id)
        } else {
            None
        }
    };
    if let Some(arc) = removed
        && let Ok(mut live) = arc.lock()
    {
        inner
            .budgets
            .add_retired_ms(&cfg.goal_id, live.clock.elapsed_ms());
        live.kill_tree();
    }
    if let Ok(mut board) = Blackboard::new(&cfg.db_path) {
        let _ = board.cancel_open_asks(proc_id);
        let _ = reap_in_db(
            inner,
            &mut board,
            &cfg.workspace_id,
            proc_id,
            (ProcessState::Failed, "Root monitor panicked".into()),
        );
    }
    inner.children.notify_changed();
}

fn run_root_monitor(
    inner: Arc<KernelInner>,
    cfg: RootConfig,
    target: MonitorTarget,
    capture: Arc<Mutex<StderrCapture>>,
) {
    let _ = target.generation;
    let ctx = OutputContext {
        db_path: cfg.db_path.clone(),
        goal_id: cfg.goal_id.clone(),
        proc_id: target.proc_id.clone(),
        repo_root: cfg.repo_root.clone(),
        terminals: cfg.terminals.clone(),
        context_threshold_pct: cfg.context_threshold_pct,
    };
    let mut pipeline = OutputPipeline::new(&cfg.preset_id);
    let mut reader = BufReader::new(target.stdout);
    let mut line = String::new();
    loop {
        match read_bounded_line(&mut reader, &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let safe_line = pipeline.push_line(&line);
                ctx.push_terminal(&pipeline.terminal_safe(&safe_line));
                match consume_safe_line(&inner, &ctx, &mut pipeline, &safe_line) {
                    LineControl::Stop => return,
                    LineControl::Handoff => {
                        if !target.cancel.load(Ordering::Acquire) {
                            let _ = perform_handoff(
                                &inner,
                                &cfg.goal_id,
                                &target.proc_id,
                                "context_threshold",
                            );
                        }
                        return;
                    }
                    LineControl::Continue => {}
                }
            }
        }
    }
    let tail = pipeline.finish();
    ctx.push_terminal(&pipeline.terminal_safe(&tail));
    let control = consume_safe_line(&inner, &ctx, &mut pipeline, &tail);
    emit_stderr_summary(
        &inner,
        &cfg.db_path,
        &cfg.goal_id,
        &target.proc_id,
        &capture,
    );
    match control {
        LineControl::Stop => return,
        LineControl::Handoff => {
            if !target.cancel.load(Ordering::Acquire) {
                let _ = perform_handoff(&inner, &cfg.goal_id, &target.proc_id, "context_threshold");
            }
            return;
        }
        LineControl::Continue => {}
    }
    if !target.cancel.load(Ordering::Acquire) {
        let _ = perform_handoff(&inner, &cfg.goal_id, &target.proc_id, "unexpected_exit");
    }
}

pub(super) fn spawn_io_monitors(
    inner: &Arc<KernelInner>,
    cfg: &RootConfig,
    target: MonitorTarget,
    mut stderr: ChildStderr,
) {
    let capture = Arc::new(Mutex::new(StderrCapture::new()));
    let stderr_capture = Arc::clone(&capture);
    let panic_proc = target.proc_id.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match stderr.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    stderr_capture
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(&text);
                }
            }
        }
    });
    let inner_ref = Arc::clone(inner);
    let cfg_clone = cfg.clone();
    let panic_inner = Arc::clone(inner);
    let panic_cfg = cfg.clone();
    thread::spawn(move || {
        let result = std::panic::catch_unwind(AssertUnwindSafe(move || {
            run_root_monitor(inner_ref, cfg_clone, target, capture);
        }));
        if result.is_err() {
            settle_root_panic(&panic_inner, &panic_cfg, &panic_proc);
        }
    });
}

pub(super) fn emit_stderr_summary(
    inner: &Arc<KernelInner>,
    db_path: &std::path::Path,
    goal_id: &GoalId,
    proc_id: &ProcessId,
    capture: &Arc<Mutex<StderrCapture>>,
) {
    let summary: Option<StderrSummary> =
        capture.lock().unwrap_or_else(|e| e.into_inner()).summary();
    if let Some(summary) = summary {
        let _ = inner.append_and_publish_transcript(
            db_path,
            &lockbay_store::NewTranscriptEvent {
                goal_id: goal_id.clone(),
                process_id: proc_id.clone(),
                kind: lockbay_core::TranscriptKind::Status,
                payload_json: redaction::stderr_payload(&summary).to_string(),
            },
        );
    }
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

    #[test]
    fn exact_limit_followed_by_newline_does_not_swallow_next_line() -> io::Result<()> {
        let mut raw = vec![b'b'; MAX_STDOUT_LINE_BYTES];
        raw.push(b'\n');
        raw.extend_from_slice(b"second\nthird\n");
        let mut reader = BufReader::new(Cursor::new(raw));
        let mut line = String::new();
        let _ = read_bounded_line(&mut reader, &mut line)?;
        assert_eq!(line.len(), MAX_STDOUT_LINE_BYTES);
        let _ = read_bounded_line(&mut reader, &mut line)?;
        assert_eq!(line, "second\n");
        let _ = read_bounded_line(&mut reader, &mut line)?;
        assert_eq!(line, "third\n");
        Ok(())
    }

    #[test]
    fn oversized_utf8_line_at_eof_survives_without_panic() -> io::Result<()> {
        let mut raw = "中".repeat(66_000 / 3 + 1).into_bytes();
        raw.extend_from_slice(b"\nnext\n");
        let mut reader = BufReader::new(Cursor::new(raw));
        let mut line = String::new();
        let _ = read_bounded_line(&mut reader, &mut line)?;
        assert!(line.len() <= MAX_STDOUT_LINE_BYTES * 2);
        let _ = read_bounded_line(&mut reader, &mut line)?;
        assert_eq!(line, "next\n");
        Ok(())
    }
}
