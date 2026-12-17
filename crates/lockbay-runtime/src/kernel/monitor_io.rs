use super::{
    budget_tracker::ingest_stdout_usage,
    budget_tree::cascade_kill_goal,
    redaction::{self, DeltaRedactor, StreamRedactor},
    service::KernelInner,
    transcript::{TranscriptFormat, parse_line},
};
use crate::manual::Terminals;
use lockbay_core::{GoalId, ProcessId};
use lockbay_store::{Blackboard, NewTranscriptEvent};
use std::{path::PathBuf, sync::Arc};

pub(super) enum LineControl {
    Continue,
    Stop,
    Handoff,
}

pub(super) struct OutputContext {
    pub db_path: PathBuf,
    pub goal_id: GoalId,
    pub proc_id: ProcessId,
    pub repo_root: PathBuf,
    pub terminals: Terminals,
    pub context_threshold_pct: u8,
}

impl OutputContext {
    pub(super) fn push_terminal(&self, safe_line: &str) {
        let trimmed = safe_line.trim_end();
        if !trimmed.is_empty() {
            self.terminals
                .push_process_output(self.proc_id.as_safe_id(), format!("{trimmed}\r\n"));
        }
    }
}

pub(super) struct OutputPipeline {
    format: TranscriptFormat,
    redactor: StreamRedactor,
    delta: DeltaRedactor,
    terminal_delta: DeltaRedactor,
}

impl OutputPipeline {
    pub(super) fn new(preset_id: &str) -> Self {
        Self {
            format: TranscriptFormat::from_preset(preset_id),
            redactor: StreamRedactor::new(),
            delta: DeltaRedactor::new(),
            terminal_delta: DeltaRedactor::new(),
        }
    }

    pub(super) fn push_line(&mut self, raw_line: &str) -> String {
        redaction::project_stdout_lines(&self.redactor.push(raw_line))
    }

    pub(super) fn terminal_safe(&mut self, safe_line: &str) -> String {
        let mut out = String::with_capacity(safe_line.len());
        for segment in safe_line.split_inclusive('\n') {
            let (line, newline) = match segment.strip_suffix('\n') {
                Some(line) => (line, "\n"),
                None => (segment, ""),
            };
            let trimmed = line.trim();
            if trimmed.starts_with('{')
                && let Ok(mut value) = serde_json::from_str::<serde_json::Value>(trimmed)
                && value.is_object()
            {
                // Only text-like leaves participate in cross-delta credential state.
                sanitize_text_keys_only(&mut value, &mut self.terminal_delta);
                out.push_str(&value.to_string());
                out.push_str(newline);
                continue;
            }
            out.push_str(&redaction::redact_text(line));
            out.push_str(newline);
        }
        out
    }

    pub(super) fn finish(&mut self) -> String {
        redaction::project_stdout_lines(&self.redactor.finish())
    }
}

fn sanitize_text_keys_only(value: &mut serde_json::Value, delta: &mut DeltaRedactor) {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                sanitize_text_keys_only(item, delta);
            }
        }
        serde_json::Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                if matches!(key.as_str(), "text" | "thinking")
                    && let serde_json::Value::String(text) = item
                {
                    *text = delta.sanitize_text(text);
                } else {
                    sanitize_text_keys_only(item, delta);
                }
            }
        }
        _ => {}
    }
}

/// Consume one already-redacted stdout chunk: usage, transcript parsing and threshold detection.
pub(super) fn consume_safe_line(
    inner: &Arc<KernelInner>,
    ctx: &OutputContext,
    pipeline: &mut OutputPipeline,
    safe_line: &str,
) -> LineControl {
    if safe_line.is_empty() {
        return LineControl::Continue;
    }
    if ingest_stdout_usage(&ctx.db_path, &ctx.goal_id, &ctx.proc_id, safe_line)
        && Blackboard::new(&ctx.db_path)
            .and_then(|b| b.goal_usage(&ctx.goal_id))
            .is_ok_and(|u| u.exhausted())
    {
        cascade_kill_goal(
            inner,
            &ctx.repo_root,
            &ctx.goal_id,
            "Goal usage budget exhausted",
        );
        return LineControl::Stop;
    }
    let mut hit_threshold = false;
    for mut item in parse_line(pipeline.format, safe_line) {
        if item
            .context_pct
            .is_some_and(|pct| pct >= ctx.context_threshold_pct)
        {
            hit_threshold = true;
        }
        item.payload_json = pipeline
            .delta
            .sanitize_payload(item.kind, &item.payload_json);
        let _ = inner.append_and_publish_transcript(
            &ctx.db_path,
            &NewTranscriptEvent {
                goal_id: ctx.goal_id.clone(),
                process_id: ctx.proc_id.clone(),
                kind: item.kind,
                payload_json: item.payload_json,
            },
        );
    }
    if hit_threshold {
        LineControl::Handoff
    } else {
        LineControl::Continue
    }
}
