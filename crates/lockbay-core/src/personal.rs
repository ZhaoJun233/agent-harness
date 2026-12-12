pub struct Daily(i64);

pub struct ManualText<'a>(&'a str);
impl<'a> ManualText<'a> {
    pub fn admit(source: &str, raw: &'a str, limit: usize) -> Option<Self> {
        let text = raw.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
        if source != "manual"
            || text.is_empty()
            || text.len() > limit.min(2048)
            || raw.chars().any(char::is_control)
        {
            return None;
        }
        let lower = text.to_ascii_lowercase();
        if [
            "bearer ",
            "-----begin ",
            "sk-",
            "ghp_",
            "github_pat_",
            "xoxb-",
            "akia",
            "authorization:",
            "lockbay_token",
            "api_key",
            "api-key",
            "password=",
            "token=",
        ]
        .iter()
        .any(|marker| lower.contains(marker))
            || lower
                .split(|ch: char| !ch.is_ascii_hexdigit())
                .any(|part| part.len() >= 64)
        {
            return None;
        }
        Some(Self(text))
    }
    pub fn text(&self) -> &str {
        self.0
    }
}

pub struct Budget {
    remaining_tokens: u64,
    remaining_rounds: u32,
    error_limit: u32,
    errors: u32,
}
impl Budget {
    pub fn new(tokens: u64, rounds: u32, error_limit: u32) -> Self {
        Self {
            remaining_tokens: tokens,
            remaining_rounds: rounds,
            error_limit,
            errors: 0,
        }
    }
    pub fn stopped(&self) -> bool {
        self.remaining_tokens == 0 || self.remaining_rounds == 0 || self.errors >= self.error_limit
    }
    pub fn record(&mut self, tokens: u64, failed: bool) {
        if self.stopped() {
            return;
        }
        self.remaining_tokens = self.remaining_tokens.saturating_sub(tokens);
        self.remaining_rounds -= 1;
        self.errors = if failed {
            self.errors.saturating_add(1)
        } else {
            0
        };
    }
}

impl Daily {
    pub fn parse(cron: &str) -> Option<Self> {
        let (minute, hour) = cron.strip_suffix(" * * *")?.split_once(' ')?;
        let number = |raw: &str, max: i64| {
            if raw.len() > 2
                || (raw.len() > 1 && raw.starts_with('0'))
                || !raw.bytes().all(|byte| byte.is_ascii_digit())
            {
                return None;
            }
            raw.parse::<i64>().ok().filter(|value| *value < max)
        };
        Some(Self(number(hour, 24)? * 3600 + number(minute, 60)? * 60))
    }
    pub fn next(&self, now: i64) -> Option<i64> {
        let delta = self.0 - now.rem_euclid(86400);
        now.checked_add(if delta <= 0 { delta + 86400 } else { delta })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_daily_and_manual_limits() {
        for raw in [
            "60 1 * * *",
            "1 24 * * *",
            "01 0 * * *",
            "0 +1 * * *",
            "0  1 * * *",
        ] {
            assert!(Daily::parse(raw).is_none());
        }
        assert_eq!(
            Daily::parse("0 0 * * *").and_then(|daily| daily.next(0)),
            Some(86400)
        );
        assert!(ManualText::admit("manual", "好", 2).is_none());
        assert!(ManualText::admit("manual", "好", 3).is_some());
        assert!(ManualText::admit("", "ok", 8).is_none());
    }
}
