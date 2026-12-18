use super::text::redact_text;

const MAX_PENDING_CHARS: usize = 65_536;
pub(super) const MAX_STDERR_CAPTURE: usize = 4096;
pub(super) const MAX_STDERR_SUMMARY: usize = 240;

/// Bounded streaming redactor: holds partial lines so secrets split across chunks are caught.
/// Over-limit fragments whose boundary cannot be proven safe are dropped and marked truncated.
#[derive(Default)]
pub(crate) struct StreamRedactor {
    pending: String,
    truncated: bool,
    discarding: bool,
}

impl StreamRedactor {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn take_truncated(&mut self) -> bool {
        std::mem::take(&mut self.truncated)
    }

    pub(crate) fn push(&mut self, chunk: &str) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        let mut out = String::new();
        let mut input = chunk;
        if self.discarding {
            let Some(pos) = input.find('\n') else {
                return out;
            };
            self.discarding = false;
            input = &input[pos + 1..];
            if input.is_empty() {
                return out;
            }
        }
        self.pending.push_str(input);
        while let Some(pos) = self.pending.find('\n') {
            let line: String = self.pending.drain(..=pos).collect();
            out.push_str(&redact_text(&line));
        }
        if self.pending.len() > MAX_PENDING_CHARS {
            let target = floor_char_boundary(&self.pending, MAX_PENDING_CHARS / 2);
            let head = &self.pending[..target];
            let cut = head
                .char_indices()
                .rev()
                .find(|(_, c)| c.is_whitespace())
                .map_or(target, |(idx, ch)| idx + ch.len_utf8());
            let flushed: String = self.pending.drain(..cut).collect();
            out.push_str(&redact_text(&flushed));
            out.push_str("[TRUNCATED]");
            self.pending.clear();
            self.truncated = true;
            self.discarding = true;
        }
        out
    }

    pub(crate) fn finish_raw(&mut self) -> String {
        std::mem::take(&mut self.pending)
    }

    pub(crate) fn finish(&mut self) -> String {
        let rest = self.finish_raw();
        if rest.is_empty() {
            return String::new();
        }
        redact_text(&rest)
    }
}

pub(super) fn floor_char_boundary(raw: &str, mut index: usize) -> usize {
    if index > raw.len() {
        index = raw.len();
    }
    while index > 0 && !raw.is_char_boundary(index) {
        index -= 1;
    }
    index
}

pub(crate) struct StderrSummary {
    pub category: &'static str,
    pub truncated: bool,
    pub summary: String,
}

pub(crate) struct StderrCapture {
    redactor: StreamRedactor,
    text: String,
    truncated: bool,
}

impl StderrCapture {
    pub(crate) fn new() -> Self {
        Self {
            redactor: StreamRedactor::new(),
            text: String::new(),
            truncated: false,
        }
    }

    pub(crate) fn push(&mut self, chunk: &str) {
        let safe = self.redactor.push(chunk);
        self.append_safe(&safe);
    }

    fn append_safe(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.redactor.take_truncated() {
            self.truncated = true;
        }
        if self.text.len() >= MAX_STDERR_CAPTURE {
            self.truncated = true;
            return;
        }
        let remaining = MAX_STDERR_CAPTURE - self.text.len();
        if text.len() > remaining {
            self.truncated = true;
            let end = floor_char_boundary(text, remaining);
            self.text.push_str(&text[..end]);
        } else {
            self.text.push_str(text);
        }
    }

    /// Default-safe stderr summary: fixed category digest only; never echoes raw diagnostics or paths.
    pub(crate) fn summary(&mut self) -> Option<StderrSummary> {
        let tail = self.redactor.finish();
        self.append_safe(&tail);
        if self.redactor.take_truncated() {
            self.truncated = true;
        }
        let lower = self.text.to_ascii_lowercase();
        if self.text.trim().is_empty() {
            return None;
        }
        let category = classify_stderr(&lower);
        let (summary, clipped) = clip_chars(safe_template(category), MAX_STDERR_SUMMARY);
        Some(StderrSummary {
            category,
            truncated: self.truncated || clipped,
            summary,
        })
    }
}

fn safe_template(category: &str) -> &'static str {
    match category {
        "rate_limit" => "rate limit detected; stderr details suppressed [REDACTED]",
        "auth" => "authentication or unauthorized failure; stderr details suppressed [REDACTED]",
        "permission" => "permission denied; stderr details suppressed [REDACTED]",
        "not_found" => "resource not found; stderr details suppressed [REDACTED]",
        "crash" => "process crash or exception; stderr details suppressed [REDACTED]",
        "protocol" => "protocol or parse error; stderr details suppressed [REDACTED]",
        _ => "stderr output suppressed; details redacted [REDACTED]",
    }
}

fn clip_chars(raw: &str, max_chars: usize) -> (String, bool) {
    let mut out = String::new();
    for (idx, ch) in raw.chars().enumerate() {
        if idx >= max_chars {
            return (out, true);
        }
        out.push(ch);
    }
    (out, false)
}

fn classify_stderr(lower: &str) -> &'static str {
    if lower.contains("rate limit") || lower.contains("429") || lower.contains("quota") {
        "rate_limit"
    } else if lower.contains("unauthorized")
        || lower.contains("401")
        || lower.contains("api key")
        || lower.contains("authentication")
    {
        "auth"
    } else if lower.contains("permission denied")
        || lower.contains("forbidden")
        || lower.contains("403")
        || lower.contains("access denied")
    {
        "permission"
    } else if lower.contains("not found") || lower.contains("404") || lower.contains("no such file")
    {
        "not_found"
    } else if lower.contains("panic")
        || lower.contains("traceback")
        || lower.contains("exception")
        || lower.contains("segmentation")
    {
        "crash"
    } else if lower.contains("invalid json")
        || lower.contains("parse error")
        || lower.contains("protocol")
    {
        "protocol"
    } else {
        "unknown"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_redactor_handles_secret_split_across_chunks() {
        let mut r = StreamRedactor::new();
        let mut out = String::new();
        out.push_str(&r.push("first Bearer top"));
        assert!(!out.contains("Bearer top"), "{out}");
        out.push_str(&r.push("secret-tail lbp_abc"));
        out.push_str(&r.push("def tail\nplain lbp_xyz ok\n"));
        out.push_str(&r.finish());
        assert!(!out.contains("topsecret-tail"));
        assert!(!out.contains("lbp_abcdef"));
        assert!(!out.contains("lbp_xyz"));
        assert!(out.contains("Bearer [REDACTED]"));
        assert!(out.contains("plain [REDACTED] ok"));
    }

    #[test]
    fn oversized_chunks_never_panic_or_leak_secret_tail() {
        let mut r = StreamRedactor::new();
        let input = format!("{}lbp_{}", "a".repeat(34_000), "B".repeat(34_000));
        let out = r.push(&input) + &r.finish();
        assert!(r.truncated || out.contains("[TRUNCATED]"));
        assert!(!out.contains(&"B".repeat(1024)));
        assert!(!out.contains("lbp_"));

        let mut r2 = StreamRedactor::new();
        let mixed = format!("{}{}", "中".repeat(22_000), "\u{3000}tail");
        let out2 = r2.push(&mixed) + &r2.finish();
        assert!(!out2.contains('\u{3000}'));
        assert!(!out2.contains("tail"));
    }

    #[test]
    fn stderr_capture_classifies_bounds_and_hides_raw_diagnostics() {
        let mut cap = StderrCapture::new();
        cap.push("Error: unauthorized API key Bearer leaked\nsecond line lbp_secret\n");
        let Some(summary) = cap.summary() else {
            panic!("missing summary");
        };
        assert_eq!(summary.category, "auth");
        assert!(!summary.truncated);
        assert!(!summary.summary.contains("leaked"));
        assert!(summary.summary.contains("[REDACTED]"));

        let mut big = StderrCapture::new();
        big.push(&format!("boom {}\n", "x".repeat(MAX_STDERR_CAPTURE + 50)));
        let Some(summary) = big.summary() else {
            panic!("missing summary");
        };
        assert!(summary.truncated);
        assert!(summary.summary.chars().count() <= MAX_STDERR_SUMMARY);
    }
}
