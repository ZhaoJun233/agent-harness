use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read},
    process::{ChildStderr, ChildStdout},
    sync::mpsc,
    thread::{self, JoinHandle},
};

const MAX_STDERR_BYTES: usize = 16 * 1024;
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn spawn_stdout_reader(
    stdout: ChildStdout,
    tx: mpsc::Sender<Result<Value, String>>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            let mut limited = (&mut reader).take((MAX_LINE_BYTES + 1) as u64);
            match limited.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) if line.len() > MAX_LINE_BYTES => {
                    let _ = tx.send(Err("stdout JSON-RPC message exceeded 2 MiB".into()));
                    break;
                }
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let parsed = serde_json::from_str::<Value>(trimmed)
                        .map_err(|err| format!("invalid JSON-RPC line: {err}"));
                    if tx.send(parsed).is_err() {
                        break;
                    }
                }
                Err(err) => {
                    let _ = tx.send(Err(format!("stdout read error: {err}")));
                    break;
                }
            }
        }
    })
}

pub(super) fn spawn_stderr_drain(mut stderr: ChildStderr) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut discarded = 0usize;
        let mut buf = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut buf) {
            if n == 0 {
                break;
            }
            discarded = discarded.saturating_add(n).min(MAX_STDERR_BYTES);
        }
        let _ = discarded;
    })
}
