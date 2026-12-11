use alloc::{string::String, vec::Vec};

pub(crate) fn is_escaped_quote(text: &[u8], idx: usize, quote: u8) -> bool {
    quote != b'\''
        && text[..idx]
            .iter()
            .rev()
            .take_while(|&&b| b == b'\\')
            .count()
            % 2
            == 1
}

pub(crate) fn strip_token_quotes(token: &str) -> String {
    if !token.contains(['"', '\'']) {
        return String::from(token);
    }
    let bytes = token.as_bytes();
    let mut out = String::with_capacity(token.len());
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        if matches!(ch, b'"' | b'\'') {
            let mut end = None;
            let mut j = i + 1;
            while j < bytes.len() {
                if bytes[j] == ch && !is_escaped_quote(bytes, j, ch) {
                    end = Some(j);
                    break;
                }
                j += 1;
            }
            if let Some(close) = end {
                out.push_str(&token[i + 1..close]);
                i = close + 1;
                continue;
            }
        }
        let next = token[i..].chars().next().map_or(1, char::len_utf8);
        out.push_str(&token[i..i + next]);
        i += next;
    }
    String::from(out.trim_matches(['"', '\'']))
}

fn strip_obfuscation_pass(text: &str, marker: char) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut quote = '\0';
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let esc = |q: char| {
            q != '\'' && chars[..i].iter().rev().take_while(|&&c| c == '\\').count() % 2 == 1
        };
        if quote != '\0' {
            if ch == quote && !esc(quote) {
                quote = '\0';
            } else if ch == marker
                && quote == '"'
                && chars.get(i + 1).is_some_and(|c| c.is_alphabetic())
            {
                i += 1;
                continue;
            }
            out.push(ch);
        } else if matches!(ch, '"' | '\'') && !esc('"') {
            quote = ch;
            out.push(ch);
        } else if ch == marker
            && chars
                .get(i + 1)
                .is_some_and(|n| n.is_alphanumeric() || matches!(n, '/' | '\\' | '.' | '-'))
        {
            i += 1;
            continue;
        } else {
            out.push(ch);
        }
        i += 1;
    }
    out
}

pub(crate) fn normalize_obfuscation(command: &str) -> String {
    let mut text = if command.contains('^') {
        strip_obfuscation_pass(command, '^')
    } else {
        String::from(command)
    };
    if text.contains('`') {
        let rebuilt: Vec<String> = text
            .split_whitespace()
            .map(|tok| {
                let ticks = tok.matches('`').count();
                let has_alpha = tok.chars().any(|c| c != '`' && c.is_alphabetic());
                if (ticks % 2 == 1)
                    || (has_alpha && ticks > 0 && !(tok.starts_with('`') && tok.ends_with('`')))
                {
                    strip_obfuscation_pass(tok, '`')
                } else {
                    String::from(tok)
                }
            })
            .collect();
        text = rebuilt.join(" ");
    }
    text
}

pub(crate) fn basename_lower(raw: &str) -> String {
    let clean = strip_token_quotes(raw);
    clean
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&clean)
        .to_ascii_lowercase()
}

pub(crate) fn strip_leading_env_and_wrappers(tokens: &[String]) -> Vec<String> {
    let mut idx = 0;
    while idx < tokens.len() {
        let tok = strip_token_quotes(&tokens[idx]);
        if is_env_assign(&tok) {
            idx += 1;
            continue;
        }
        let base = basename_lower(&tok);
        let head = base.strip_suffix(".exe").unwrap_or(&base);
        if matches!(
            head,
            "env" | "command" | "nohup" | "exec" | "time" | "nice" | "timeout"
        ) {
            idx = skip_wrapper_args(head, tokens, idx + 1);
            continue;
        }
        break;
    }
    tokens[idx..].to_vec()
}

fn is_env_assign(tok: &str) -> bool {
    let Some((lhs, _)) = tok.split_once('=') else {
        return false;
    };
    let mut bytes = lhs.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn skip_wrapper_args(head: &str, tokens: &[String], mut idx: usize) -> usize {
    while idx < tokens.len() {
        let opt = strip_token_quotes(&tokens[idx]);
        let takes_val = match head {
            "env" => matches!(opt.as_str(), "-u" | "--unset" | "-C" | "--chdir"),
            "nice" => matches!(opt.as_str(), "-n" | "--adjustment"),
            "timeout" => matches!(opt.as_str(), "-k" | "--kill-after" | "-s" | "--signal"),
            _ => false,
        };
        if takes_val {
            idx += 2;
        } else if opt == "--" {
            idx += 1;
            break;
        } else if opt.starts_with('-') {
            idx += 1;
        } else {
            break;
        }
    }
    if head == "timeout" && idx < tokens.len() {
        idx += 1;
    }
    idx
}

pub(crate) fn extract_wrapper_payload(tokens: &[String]) -> Option<String> {
    let first = tokens.first()?;
    let base = basename_lower(first);
    let head = base.strip_suffix(".exe").unwrap_or(&base);
    if head == "eval" && tokens.len() > 1 {
        return Some(join_unquoted(&tokens[1..]));
    }
    let posix = matches!(head, "sh" | "bash" | "zsh" | "dash" | "ksh" | "ash");
    let pwsh = matches!(head, "pwsh" | "powershell");
    if !posix && !pwsh && head != "cmd" {
        return None;
    }
    for (idx, raw) in tokens.iter().enumerate().skip(1) {
        let flag = strip_token_quotes(raw);
        let low = flag.to_ascii_lowercase();
        if head == "cmd" && flag.len() > 2 && (low.starts_with("/c") || low.starts_with("/k")) {
            let mut parts = Vec::new();
            let attached = flag[2..].trim();
            if !attached.is_empty() {
                parts.push(String::from(attached));
            }
            parts.extend(tokens[idx + 1..].iter().cloned());
            let joined = strip_token_quotes(&parts.join(" "));
            let trimmed = joined.trim();
            if !trimmed.is_empty() {
                return Some(String::from(trimmed));
            }
        }
        let matched = if posix {
            flag.starts_with('-')
                && flag.ends_with('c')
                && flag.len() >= 2
                && flag[1..].bytes().all(|b| b.is_ascii_alphabetic())
        } else if head == "cmd" {
            matches!(low.as_str(), "/c" | "/k" | "-c")
        } else {
            matches!(low.as_str(), "-c" | "-command" | "/c" | "/command")
        };
        if matched && idx + 1 < tokens.len() {
            let joined = join_unquoted(&tokens[idx + 1..]);
            return Some(if pwsh { unwrap_braces(&joined) } else { joined });
        }
    }
    if pwsh && tokens.len() > 1 {
        let tail = join_unquoted(&tokens[1..]);
        let trimmed = tail.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') {
            return Some(unwrap_braces(trimmed));
        }
    }
    None
}

fn join_unquoted(tokens: &[String]) -> String {
    tokens
        .iter()
        .map(|t| strip_token_quotes(t))
        .collect::<Vec<_>>()
        .join(" ")
}

fn unwrap_braces(text: &str) -> String {
    let trimmed = text.trim();
    if let Some(inner) = trimmed.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
        return String::from(inner.trim());
    }
    String::from(trimmed)
}
