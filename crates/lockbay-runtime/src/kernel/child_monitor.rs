use super::{
    child_finish::{reap_exited_child, settle_child_panic},
    monitor_io::{LineControl, OutputContext, OutputPipeline, consume_safe_line},
    redaction::StderrCapture,
    root_monitor::{emit_stderr_summary, read_bounded_line},
    service::KernelInner,
};
use crate::manual::Terminals;
use lockbay_core::{GoalId, ProcessId, ProcessKind};
use std::{
    io::{BufReader, Read},
    panic::AssertUnwindSafe,
    path::PathBuf,
    process::{ChildStderr, ChildStdout},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

pub(super) struct ChildMeta {
    pub workspace_id: String,
    pub goal_id: GoalId,
    pub proc_id: ProcessId,
    pub kind: ProcessKind,
    pub preset_id: String,
    pub repo_root: PathBuf,
    pub db_path: PathBuf,
    pub terminals: Terminals,
    pub cancel: Arc<AtomicBool>,
}

pub(super) struct ChildMonitorSpec {
    pub meta: ChildMeta,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
}

fn run_child_monitor(
    inner: &Arc<KernelInner>,
    meta: ChildMeta,
    stdout: ChildStdout,
    capture: Arc<Mutex<StderrCapture>>,
) {
    let ctx = OutputContext {
        db_path: meta.db_path.clone(),
        goal_id: meta.goal_id.clone(),
        proc_id: meta.proc_id.clone(),
        repo_root: meta.repo_root.clone(),
        terminals: meta.terminals.clone(),
        context_threshold_pct: 101,
    };
    let mut pipeline = OutputPipeline::new(&meta.preset_id);
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        match read_bounded_line(&mut reader, &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let safe_line = pipeline.push_line(&line);
                ctx.push_terminal(&pipeline.terminal_safe(&safe_line));
                if matches!(
                    consume_safe_line(inner, &ctx, &mut pipeline, &safe_line),
                    LineControl::Stop
                ) {
                    return;
                }
            }
        }
    }
    let tail = pipeline.finish();
    ctx.push_terminal(&pipeline.terminal_safe(&tail));
    let _ = consume_safe_line(inner, &ctx, &mut pipeline, &tail);
    emit_stderr_summary(inner, &meta.db_path, &meta.goal_id, &meta.proc_id, &capture);
    if !meta.cancel.load(Ordering::Acquire) {
        reap_exited_child(inner, &meta);
    }
}

pub(super) fn spawn_child_monitors(inner: &Arc<KernelInner>, spec: ChildMonitorSpec) {
    let ChildMonitorSpec {
        meta,
        stdout,
        mut stderr,
    } = spec;
    let capture = Arc::new(Mutex::new(StderrCapture::new()));
    let stderr_capture = Arc::clone(&capture);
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
    let panic_inner = Arc::clone(inner);
    let panic_meta = ChildMeta {
        workspace_id: meta.workspace_id.clone(),
        goal_id: meta.goal_id.clone(),
        proc_id: meta.proc_id.clone(),
        kind: meta.kind,
        preset_id: meta.preset_id.clone(),
        repo_root: meta.repo_root.clone(),
        db_path: meta.db_path.clone(),
        terminals: meta.terminals.clone(),
        cancel: Arc::clone(&meta.cancel),
    };
    thread::spawn(move || {
        let result = std::panic::catch_unwind(AssertUnwindSafe(move || {
            run_child_monitor(&inner_ref, meta, stdout, capture);
        }));
        if result.is_err() {
            settle_child_panic(&panic_inner, &panic_meta);
        }
    });
}
