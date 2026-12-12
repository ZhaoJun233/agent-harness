use core::fmt;

/// 脱敏密钥包装类型：在 Debug 与 Display 输出中始终隐藏真实内容，防止密钥泄露到日志或错误消息。
#[derive(Clone)]
pub struct RedactedSecret<T>(T);

impl<T> RedactedSecret<T> {
    pub fn new(value: T) -> Self {
        Self(value)
    }

    pub fn expose(&self) -> &T {
        &self.0
    }
}

impl<T: AsRef<[u8]>> RedactedSecret<T> {
    /// 恒定时间字节比较，避免令牌校验产生时序侧信道。
    pub fn matches_bytes(&self, candidate: &[u8]) -> bool {
        let expected = self.0.as_ref();
        if expected.len() != candidate.len() {
            return false;
        }
        let mut diff = 0u8;
        for (&a, &b) in expected.iter().zip(candidate.iter()) {
            diff |= a ^ b;
        }
        diff == 0
    }
}

impl<T> fmt::Debug for RedactedSecret<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl<T> fmt::Display for RedactedSecret<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[cfg(test)]
mod tests {
    use super::RedactedSecret;
    use alloc::{format, string::String};

    #[test]
    fn never_leaks_secret_in_debug_or_display() {
        let secret = RedactedSecret::new(String::from("super-secret-daemon-token-123"));
        assert_eq!(format!("{secret}"), "[REDACTED]");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(secret.expose(), "super-secret-daemon-token-123");
    }

    #[test]
    fn constant_time_matching_checks_exact_bytes() {
        let secret = RedactedSecret::new(String::from("abcdef0123456789"));
        assert!(secret.matches_bytes(b"abcdef0123456789"));
        assert!(!secret.matches_bytes(b"abcdef0123456788"));
        assert!(!secret.matches_bytes(b"abcdef"));
        assert!(!secret.matches_bytes(b""));
    }
}
