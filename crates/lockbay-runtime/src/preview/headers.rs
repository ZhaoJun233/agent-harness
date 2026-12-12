use super::{
    Proxy,
    target::{TOKEN, clean_query, invalid_chars},
};
use axum::http::{HeaderMap, HeaderValue, header::*};
use std::collections::HashSet;
use url::{Position, Url};

pub(super) fn text<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    h.get(k)?.to_str().ok()
}
pub(super) fn for_origin(s: &str, origin: &str) -> bool {
    s == origin || s.strip_prefix(origin).is_some_and(|p| p.starts_with('/'))
}
fn reserved(name: &str) -> bool {
    matches!(name, "__lockbay_preview_auth" | "__harness_preview_auth")
        || name.starts_with("__lockbay_preview_auth_")
        || name.starts_with("__harness_preview_auth_")
}
fn hops(h: &HeaderMap) -> HashSet<String> {
    let mut s: HashSet<_> = [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "trailers",
        "transfer-encoding",
        "upgrade",
    ]
    .map(String::from)
    .into();
    for v in h.get_all(CONNECTION) {
        if let Ok(v) = v.to_str() {
            s.extend(v.split(',').map(|s| s.trim().to_ascii_lowercase()));
        }
    }
    s
}
pub(super) fn upstream(h: &HeaderMap, p: &Proxy, ws: bool) -> HeaderMap {
    let drop = hops(h);
    let mut out = HeaderMap::new();
    for (k, v) in h {
        let n = k.as_str();
        if drop.contains(n)
            || n.starts_with("x-harness-")
            || n.starts_with("x-lockbay-")
            || matches!(
                n,
                "host" | "content-length" | "accept-encoding" | "forwarded"
            )
            || n.starts_with("x-forwarded-")
            || ws && n.starts_with("sec-websocket-")
        {
            continue;
        }
        let value = match n {
            "cookie" => {
                let Some(s) = v.to_str().ok() else { continue };
                let s = s
                    .split(';')
                    .map(str::trim)
                    .filter(|x| !reserved(x.split('=').next().unwrap_or("").trim()))
                    .collect::<Vec<_>>()
                    .join("; ");
                if s.is_empty() {
                    continue;
                }
                HeaderValue::from_str(&s).ok()
            }
            "origin" if v == p.origin.as_str() => HeaderValue::from_str(&p.target.origin).ok(),
            "referer" => {
                let Some(s) = v.to_str().ok().filter(|s| for_origin(s, &p.origin)) else {
                    continue;
                };
                let Ok(mut url) = Url::parse(s) else { continue };
                let (_, q) = clean_query(url.query().unwrap_or(""));
                url.set_query((!q.is_empty()).then_some(q.as_str()));
                url.set_fragment(None);
                HeaderValue::from_str(&format!(
                    "{}{}",
                    p.target.origin,
                    &url[Position::BeforePath..]
                ))
                .ok()
            }
            _ => Some(v.clone()),
        };
        if let Some(v) = value {
            out.append(k, v);
        }
    }
    if !ws && let Ok(v) = HeaderValue::from_str(&p.target.authority) {
        out.insert(HOST, v);
    }
    out
}
fn location(raw: &str, p: &Proxy, via: bool) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || invalid_chars(raw) || raw.starts_with("//") || raw.contains('\\') {
        return None;
    }
    let base = Url::parse(&p.target.origin).ok()?;
    let checked = base.join(raw).ok()?;
    if checked.username() != ""
        || checked.password().is_some()
        || !(checked.origin() == base.origin()
            || checked.origin() == Url::parse(&p.origin).ok()?.origin())
    {
        return None;
    }
    let mut rel = if Url::parse(raw).is_ok() {
        format!(
            "/{}",
            checked[Position::BeforePath..].trim_start_matches('/')
        )
    } else {
        raw.to_owned()
    };
    if via {
        let (before, frag) = rel.split_once('#').unwrap_or((&rel, ""));
        let (path, qs) = before.split_once('?').unwrap_or((before, ""));
        let (_, qs) = clean_query(qs);
        rel = format!(
            "{path}?{qs}{}{TOKEN}={}{}{}",
            if qs.is_empty() { "" } else { "&" },
            p.auth,
            if frag.is_empty() { "" } else { "#" },
            frag
        );
    }
    Some(rel)
}
pub(super) fn response(raw: &HeaderMap, p: &Proxy, html: bool, via: bool) -> Option<HeaderMap> {
    let drop = hops(raw);
    let mut h = HeaderMap::new();
    for (k, v) in raw {
        let n = k.as_str();
        if drop.contains(n)
            || matches!(
                n,
                "x-frame-options" | "referrer-policy" | "alt-svc" | "refresh"
            )
            || html
                && matches!(
                    n,
                    "content-length" | "content-encoding" | "content-type" | "etag" | "content-md5"
                )
        {
            continue;
        }
        if n == "set-cookie" && reserved(v.to_str().ok()?.split('=').next()?.trim()) {
            continue;
        }
        let value = match n {
            "location" => HeaderValue::from_str(&location(v.to_str().ok()?, p, via)?).ok()?,
            "content-security-policy" | "content-security-policy-report-only" => {
                let s = csp(v.to_str().ok()?, html.then_some(&p.bridge.hash));
                if s.is_empty() {
                    continue;
                }
                HeaderValue::from_str(&s).ok()?
            }
            _ => v.clone(),
        };
        h.append(k, value);
    }
    h.insert(REFERRER_POLICY, HeaderValue::from_static("same-origin"));
    if html {
        h.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
    }
    if via {
        h.append(
            SET_COOKIE,
            HeaderValue::from_str(&format!(
                "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1800",
                p.cookie, p.auth
            ))
            .ok()?,
        );
    }
    Some(h)
}
pub(super) fn csp(raw: &str, hash: Option<&str>) -> String {
    raw.split(',')
        .filter_map(|policy| {
            let mut dirs: Vec<_> = policy
                .split(';')
                .filter_map(|d| {
                    let mut tok = d.split_whitespace();
                    let name = tok.next()?;
                    (!name.eq_ignore_ascii_case("frame-ancestors"))
                        .then(|| (name.to_ascii_lowercase(), d.trim().to_owned()))
                })
                .collect();
            let has_script = dirs
                .iter()
                .any(|(k, _)| matches!(k.as_str(), "script-src" | "script-src-elem"));
            if let Some(hash) = hash {
                for (k, v) in &mut dirs {
                    if !(matches!(k.as_str(), "script-src" | "script-src-elem")
                        || !has_script && k == "default-src")
                    {
                        continue;
                    }
                    let vals: Vec<_> = v.split_whitespace().skip(1).collect();
                    if vals.contains(&hash)
                        || vals.contains(&"'unsafe-inline'")
                            && !vals.iter().any(|s| {
                                s.starts_with("'nonce-")
                                    || s.starts_with("'sha")
                                    || *s == "'strict-dynamic'"
                            })
                    {
                        continue;
                    }
                    if vals == ["'none'"] {
                        *v = k.clone();
                    }
                    v.push(' ');
                    v.push_str(hash);
                }
            }
            (!dirs.is_empty()).then(|| {
                dirs.into_iter()
                    .map(|(_, v)| v)
                    .collect::<Vec<_>>()
                    .join("; ")
            })
        })
        .collect::<Vec<_>>()
        .join(", ")
}
