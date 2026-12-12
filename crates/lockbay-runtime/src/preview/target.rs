use crate::artifacts::{ArtifactError as E, Result};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use url::{Position, Url, form_urlencoded};

pub(super) const TOKEN: &str = "__lockbay_preview_token";
const LEGACY_TOKEN: &str = "__harness_preview_token";

#[derive(Clone)]
pub(super) struct Target {
    pub address: SocketAddr,
    pub origin: String,
    pub authority: String,
    pub normalized: String,
}

pub(super) fn forbidden(msg: impl Into<String>) -> E {
    E::Forbidden(msg.into())
}
pub(super) fn invalid_chars(s: &str) -> bool {
    s.chars().any(|c| c.is_control() || c == ' ')
}

impl Target {
    pub(super) fn parse(raw: &str) -> Result<Self> {
        if raw.is_empty() || invalid_chars(raw) {
            return Err(forbidden(
                "Target URL must not contain whitespace or control characters",
            ));
        }
        let (scheme, rest) = raw.split_once("://").unwrap_or(("", ""));
        if !scheme.eq_ignore_ascii_case("http") {
            return Err(forbidden("Only http:// loopback URLs are allowed"));
        }
        let auth = rest.split(['/', '?', '#']).next().unwrap_or("");
        if auth.contains(['@', '\\']) {
            return Err(forbidden(
                "Userinfo or backslashes are not allowed in target URL",
            ));
        }
        let (host, port) = if auth.starts_with('[') {
            let (ip, tail) = auth
                .split_once(']')
                .ok_or_else(|| forbidden("Invalid loopback address"))?;
            (&ip[1..], tail.strip_prefix(':'))
        } else {
            auth.split_once(':')
                .map_or((auth, None), |(h, p)| (h, Some(p)))
        };
        let host = host.to_ascii_lowercase();
        let ip = match host.as_str() {
            "127.0.0.1" | "localhost" => IpAddr::V4(Ipv4Addr::LOCALHOST),
            "::1" if auth.starts_with("[::1]") => IpAddr::V6(Ipv6Addr::LOCALHOST),
            _ => {
                return Err(forbidden(format!(
                    "Non-loopback host '{}' is forbidden",
                    if host.is_empty() { "empty" } else { &host }
                )));
            }
        };
        let port = match port.filter(|p| !p.is_empty()) {
            Some(p) if p.bytes().all(|b| b.is_ascii_digit()) => p
                .parse::<u16>()
                .map_err(|_| forbidden("Invalid port in target URL"))?,
            Some(_) => return Err(forbidden("Invalid port in target URL")),
            None => 0,
        };
        if port == 0 {
            return Err(forbidden("Explicit loopback port (1-65535) is required"));
        }
        if rest[auth.len()..]
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .contains('\\')
        {
            return Err(forbidden(
                "Path contains forbidden control characters or backslashes",
            ));
        }
        let url = Url::parse(raw).map_err(|_| forbidden("Invalid target URL"))?;
        let authority = format!("{}:{port}", if ip.is_ipv6() { "[::1]" } else { &host });
        let origin = format!("http://{authority}");
        let normalized = format!(
            "{origin}/{}",
            url[Position::BeforePath..].trim_start_matches('/')
        );
        Ok(Self {
            address: SocketAddr::new(ip, port),
            origin,
            authority,
            normalized,
        })
    }
}

pub(super) fn clean_query(raw: &str) -> (Option<String>, String) {
    let mut token = None;
    let mut kept = vec![];
    for part in raw.split('&') {
        if let Some((key, value)) = form_urlencoded::parse(part.as_bytes()).next()
            && matches!(key.as_ref(), TOKEN | LEGACY_TOKEN)
        {
            if key == TOKEN {
                token = Some(value.into_owned());
            }
            continue;
        }
        kept.push(part);
    }
    (token, kept.join("&"))
}

pub(super) fn entry_url(origin: &str, target: &Target, token: &str) -> Result<String> {
    let url = Url::parse(&target.normalized).map_err(|_| forbidden("Invalid target URL"))?;
    let mut qp = form_urlencoded::Serializer::new(String::new());
    qp.extend_pairs(
        url.query_pairs()
            .filter(|(key, _)| !matches!(key.as_ref(), TOKEN | LEGACY_TOKEN)),
    );
    qp.append_pair(TOKEN, token);
    Ok(format!(
        "{origin}{}?{}{}",
        url.path(),
        qp.finish(),
        &url[Position::AfterQuery..]
    ))
}

#[cfg(test)]
mod tests {
    use super::clean_query;

    #[test]
    fn removes_both_query_keys_but_only_accepts_lockbay() {
        let (token, rest) =
            clean_query("__lockbay_preview_token=new&x=1&__harness_preview_token=old");
        assert_eq!(token.as_deref(), Some("new"));
        assert_eq!(rest, "x=1");
        assert_eq!(
            clean_query("__harness_preview_token=old"),
            (None, String::new())
        );
    }
}
