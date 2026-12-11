use crate::policy_shell::{
    extract_wrapper_payload, is_escaped_quote, normalize_obfuscation,
    strip_leading_env_and_wrappers,
};
use alloc::{string::String, vec::Vec};

const MAX_WRAPPER_DEPTH: usize = 4;

pub(crate) fn split_tokens(segment: &str) -> Vec<String> {
    let bytes = segment.as_bytes();
    let mut tokens = Vec::new();
    let mut buf = String::new();
    let mut quote = 0u8;
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        if quote != 0 {
            if ch == quote && !is_escaped_quote(bytes, i, quote) {
                quote = 0;
            }
            let step = segment[i..].chars().next().map_or(1, char::len_utf8);
            buf.push_str(&segment[i..i + step]);
            i += step;
        } else if matches!(ch, b'"' | b'\'') && !is_escaped_quote(bytes, i, b'"') {
            quote = ch;
            buf.push(ch as char);
            i += 1;
        } else if ch.is_ascii_whitespace() {
            if !buf.is_empty() {
                tokens.push(core::mem::take(&mut buf));
            }
            i += 1;
        } else {
            let step = segment[i..].chars().next().map_or(1, char::len_utf8);
            buf.push_str(&segment[i..i + step]);
            i += step;
        }
    }
    if !buf.is_empty() {
        tokens.push(buf);
    }
    if quote != 0 {
        return segment.split_whitespace().map(String::from).collect();
    }
    tokens
}

pub(crate) fn collect_segments(command: &str) -> Vec<String> {
    let deobf = normalize_obfuscation(command);
    let mut out = Vec::new();
    collect_recursive(command, 0, &mut out);
    if deobf != command {
        collect_recursive(&deobf, 0, &mut out);
    }
    let mut deduped = Vec::new();
    for seg in out {
        if !deduped.contains(&seg) {
            deduped.push(seg);
        }
    }
    deduped
}

fn collect_recursive(command: &str, depth: usize, out: &mut Vec<String>) {
    let mut parts = Vec::new();
    parts.push(String::from(command));
    extract_subshells(command, depth, &mut parts);
    for part in parts {
        for seg in split_top_level(&part) {
            let cmd_tokens = strip_leading_env_and_wrappers(&split_tokens(&seg));
            let inner = extract_wrapper_payload(&cmd_tokens);
            out.push(seg);
            if let Some(payload) = inner
                && depth < MAX_WRAPPER_DEPTH
            {
                collect_recursive(&payload, depth + 1, out);
            }
        }
    }
}

fn extract_subshells(command: &str, depth: usize, found: &mut Vec<String>) {
    if depth >= MAX_WRAPPER_DEPTH {
        return;
    }
    let bytes = command.as_bytes();
    let mut quote = 0u8;
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        if quote != 0 {
            if ch == quote && !is_escaped_quote(bytes, i, quote) {
                quote = 0;
            }
        } else if matches!(ch, b'"' | b'\'') && !is_escaped_quote(bytes, i, b'"') {
            quote = ch;
        }
        let two = bytes.get(i..i + 2);
        if (quote != b'\'' && two == Some(b"$("))
            || (quote == 0 && matches!(two, Some(b"<(" | b">(")))
        {
            if let Some((inner, next)) = scan_dollar_subshell(command, i) {
                found.push(String::from(inner));
                extract_subshells(inner, depth + 1, found);
                i = next;
                continue;
            }
            return;
        }
        if quote != b'\''
            && ch == b'`'
            && let Some(rel) = command[i + 1..].find('`')
        {
            let inner = &command[i + 1..i + 1 + rel];
            if !inner.is_empty() {
                found.push(String::from(inner));
            }
            i += rel + 2;
            continue;
        }
        i += 1;
    }
}

fn scan_dollar_subshell(command: &str, start: usize) -> Option<(&str, usize)> {
    let bytes = command.as_bytes();
    let mut depth = 1usize;
    let mut quote = 0u8;
    let mut i = start + 2;
    while i < bytes.len() {
        let ch = bytes[i];
        if quote != 0 {
            if ch == quote && !is_escaped_quote(bytes, i, quote) {
                quote = 0;
            }
        } else if matches!(ch, b'"' | b'\'') && !is_escaped_quote(bytes, i, b'"') {
            quote = ch;
        } else if ch == b'(' {
            depth += 1;
        } else if ch == b')' {
            depth -= 1;
            if depth == 0 {
                return Some((&command[start + 2..i], i + 1));
            }
        }
        i += 1;
    }
    None
}

fn split_top_level(part: &str) -> Vec<String> {
    let bytes = part.as_bytes();
    let mut segments = Vec::new();
    let mut start = 0;
    let mut quote = 0u8;
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        if quote != 0 {
            if ch == quote && !is_escaped_quote(bytes, i, quote) {
                quote = 0;
            }
        } else if matches!(ch, b'"' | b'\'') && !is_escaped_quote(bytes, i, b'"') {
            quote = ch;
        } else if matches!(ch, b';' | b'|' | b'&' | b'\r' | b'\n') {
            let piece = strip_outer_parens(&part[start..i]);
            if !piece.is_empty() {
                segments.push(String::from(piece));
            }
            let two = bytes.get(i..i + 2);
            i += if matches!(two, Some(b"&&" | b"||")) {
                2
            } else {
                1
            };
            start = i;
            continue;
        }
        i += 1;
    }
    let tail = strip_outer_parens(&part[start..]);
    if !tail.is_empty() {
        segments.push(String::from(tail));
    }
    segments
}

fn strip_outer_parens(raw: &str) -> &str {
    let mut text = raw.trim();
    while text.starts_with('(') && text.ends_with(')') && matching_outer_paren(text) {
        text = text[1..text.len() - 1].trim();
    }
    text
}

fn matching_outer_paren(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut depth = 0usize;
    let mut quote = 0u8;
    for (i, &ch) in bytes.iter().enumerate() {
        if quote != 0 {
            if ch == quote && !is_escaped_quote(bytes, i, quote) {
                quote = 0;
            }
        } else if matches!(ch, b'"' | b'\'') && !is_escaped_quote(bytes, i, b'"') {
            quote = ch;
        } else if ch == b'(' {
            depth += 1;
        } else if ch == b')' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return i == bytes.len() - 1;
            }
        }
    }
    false
}
