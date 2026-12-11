use crate::{
    policy_parse::{collect_segments, split_tokens},
    policy_shell::{basename_lower, strip_leading_env_and_wrappers, strip_token_quotes},
};
use alloc::vec::Vec;

/// Returns true when the command matches the BLOCKED catastrophic destruction rules.
pub fn is_catastrophic_command(command: &str) -> bool {
    if is_fork_bomb(command) {
        return true;
    }
    let segments = collect_segments(command);
    if segments.is_empty() {
        return segment_catastrophic(command);
    }
    segments.iter().any(|seg| segment_catastrophic(seg))
}

fn segment_catastrophic(segment: &str) -> bool {
    let tokens = strip_leading_env_and_wrappers(&split_tokens(segment));
    let cmd_text = tokens
        .iter()
        .map(|t| strip_token_quotes(t))
        .collect::<Vec<_>>()
        .join(" ");
    if is_fork_bomb(segment)
        || is_format_drive(segment)
        || is_format_drive(&cmd_text)
        || is_dd_device(segment)
    {
        return true;
    }
    if let Some(first) = tokens.first()
        && is_blocked_command(&basename_lower(first))
    {
        return true;
    }
    is_rm_root_danger(&tokens, segment, &cmd_text)
}

fn is_fork_bomb(text: &str) -> bool {
    let compact: alloc::string::String = text.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains(":(){:|:&};:")
}

fn is_format_drive(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("format.com")
        .or_else(|| lower.strip_prefix("format"));
    let Some(after) = rest else { return false };
    let Some(first) = after.chars().next() else {
        return false;
    };
    if !first.is_whitespace() {
        return false;
    }
    let trimmed = after.trim_start();
    let bytes = trimmed.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_dd_device(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut has_dd = false;
    let mut i = 0;
    while i + 2 <= bytes.len() {
        if &bytes[i..i + 2] == b"dd"
            && (i == 0 || !is_word_byte(bytes[i - 1]))
            && (i + 2 == bytes.len() || !is_word_byte(bytes[i + 2]))
        {
            has_dd = true;
            i += 2;
            break;
        }
        i += 1;
    }
    if !has_dd {
        return false;
    }
    while i + 3 <= bytes.len() {
        if &bytes[i..i + 3] == b"of=" && (i == 0 || !is_word_byte(bytes[i - 1])) {
            let after = &lower[i + 3..];
            let unquoted = after
                .strip_prefix('"')
                .or_else(|| after.strip_prefix('\''))
                .unwrap_or(after);
            if unquoted.starts_with("/dev/") {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_blocked_command(base_lower: &str) -> bool {
    let name = base_lower.strip_suffix(".exe").unwrap_or(base_lower);
    if matches!(
        name,
        "diskpart" | "fdisk" | "shutdown" | "reboot" | "poweroff" | "halt" | "bcdedit" | "mkfs"
    ) {
        return true;
    }
    name.strip_prefix("mkfs.")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(is_word_byte))
}

fn is_rm_root_danger(tokens: &[alloc::string::String], segment: &str, cmd_text: &str) -> bool {
    let Some(first) = tokens.first() else {
        return false;
    };
    let name = basename_lower(first);
    if !matches!(
        name.as_str(),
        "rm" | "rm.exe" | "rmdir" | "rd" | "remove-item" | "ri" | "del" | "erase"
    ) {
        return false;
    }
    if !matches!(name.as_str(), "rmdir" | "rd")
        && !(has_recursive_flag(segment) || has_recursive_flag(cmd_text))
    {
        return false;
    }
    tokens[1..].iter().any(|raw| {
        let tok = strip_token_quotes(raw);
        if tok.is_empty() || tok.starts_with('-') {
            return false;
        }
        let norm = if tok.len() > 1 {
            tok.trim_end_matches('/')
        } else {
            tok.as_str()
        };
        is_root_danger_target(&tok)
            || is_root_danger_target(norm)
            || is_slash_root(&tok)
            || is_win_root(&tok)
    })
}

fn has_recursive_flag(text: &str) -> bool {
    text.split_whitespace().any(|tok| {
        let low = tok.to_ascii_lowercase();
        if matches!(low.as_str(), "-recurse" | "--recursive" | "/s") {
            return true;
        }
        low.strip_prefix('-').is_some_and(|flags| {
            !flags.is_empty()
                && flags.bytes().all(|b| b.is_ascii_alphabetic())
                && flags.bytes().any(|b| b == b'r')
        })
    })
}

fn is_root_danger_target(tok: &str) -> bool {
    matches!(
        tok.to_ascii_uppercase().as_str(),
        "/" | "/*" | "~" | "~/" | "$HOME" | "${HOME}" | "%SYSTEMROOT%" | "%WINDIR%"
    )
}

fn is_slash_root(tok: &str) -> bool {
    let trimmed = tok.strip_suffix('*').unwrap_or(tok);
    !trimmed.is_empty() && trimmed.bytes().all(|b| b == b'/')
}

fn is_win_root(tok: &str) -> bool {
    let b = tok.as_bytes();
    if b.len() < 2 || !b[0].is_ascii_alphabetic() || b[1] != b':' {
        return false;
    }
    matches!(
        &b[2..],
        [] | [b'/'] | [b'\\'] | [b'*'] | [b'/', b'*'] | [b'\\', b'*']
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_direct_wrapped_and_obfuscated_catastrophic_commands() {
        for bad in [
            "rm -rf /",
            "rm -rf ~/",
            "rmdir /s C:\\",
            "shutdown -h now",
            "mkfs.ext4 /dev/sda1",
            "format C:",
            "dd if=/dev/zero of=/dev/sda",
            ":(){ :|:& };:",
            "sh -c 'rm -rf /'",
            "cmd /c \"format C:\"",
            "env FOO=1 r^m -rf /",
            "echo $(shutdown -r now)",
        ] {
            assert!(is_catastrophic_command(bad), "expected blocked: {bad}");
        }
        for ok in [
            "pytest -q",
            "cargo test --workspace",
            "rm -rf ./tmp",
            "git push origin main",
            "echo format C:",
        ] {
            assert!(!is_catastrophic_command(ok), "expected not blocked: {ok}");
        }
    }
}
