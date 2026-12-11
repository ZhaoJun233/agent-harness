use alloc::{string::String, vec::Vec};

/// Strip ANSI OSC/CSI/ESC escape sequences, NUL/BEL bytes, and apply CR overwrite semantics.
pub fn strip_ansi(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let bytes = raw.as_bytes();
    let mut cleaned = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b
            && let Some(next) = skip_escape(bytes, i)
        {
            i = next;
            continue;
        }
        if !matches!(bytes[i], 0x00 | 0x07) {
            cleaned.push(bytes[i]);
        }
        i += 1;
    }
    let text = String::from_utf8_lossy(&cleaned).replace("\r\n", "\n");
    let mut out = String::with_capacity(text.len());
    for (idx, line) in text.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(line.rsplit('\r').next().unwrap_or(""));
    }
    out
}

fn skip_escape(bytes: &[u8], start: usize) -> Option<usize> {
    let second = *bytes.get(start + 1)?;
    match second {
        // OSC: ESC ] ... (BEL | ESC \)
        b']' => {
            let mut j = start + 2;
            while j < bytes.len() {
                if bytes[j] == 0x07 {
                    return Some(j + 1);
                }
                if bytes[j] == 0x1b && bytes.get(j + 1) == Some(&b'\\') {
                    return Some(j + 2);
                }
                if bytes[j] == 0x1b {
                    return None;
                }
                j += 1;
            }
            None
        }
        // CSI: ESC [ [0-?]* [ -/]* [@-~]
        b'[' => {
            let mut j = start + 2;
            while j < bytes.len() && (0x30..=0x3f).contains(&bytes[j]) {
                j += 1;
            }
            while j < bytes.len() && (0x20..=0x2f).contains(&bytes[j]) {
                j += 1;
            }
            bytes
                .get(j)
                .filter(|&&b| (0x40..=0x7e).contains(&b))
                .map(|_| j + 1)
        }
        // Two-char ESC: ESC [@-Z\-_]
        b'@'..=b'Z' | b'\\' | b']'..=b'_' => Some(start + 2),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_osc_csi_esc_and_applies_carriage_return_overwrite() {
        let input = "\x1b]0;window title\x07\x1b[32mhello\x1b[0m\x00\x07\r\nold\rnew\n\x1bMline";
        assert_eq!(strip_ansi(input), "hello\nnew\nline");
    }

    #[test]
    fn strips_osc_with_st_terminator_and_preserves_utf8() {
        let input = "\x1b]8;;https://example.com\x1b\\中文\x1b]8;;\x1b\\";
        assert_eq!(strip_ansi(input), "中文");
    }
}
