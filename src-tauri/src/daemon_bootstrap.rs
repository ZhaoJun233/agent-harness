use std::{
    env,
    io::{Read, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
pub const DEFAULT_DAEMON_PORT: u16 = 18420;
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);
const MAX_HEAD: usize = 1024;
const MAX_BODY: usize = 512;
const MAX_TOTAL: usize = 2048;
/// 私有归属记录 `<data_dir>/daemon.ownership`（含仅落盘的 shutdown_secret）。
#[rustfmt::skip]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OwnershipProof { pub instance_id: String, pub challenge: String, pub shutdown_secret: String, pub pid: u32, pub parent_pid: Option<u32> }
/// 无凭据挑战响应（绝不含 shutdown_secret）。
#[rustfmt::skip]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OwnershipChallenge { pub instance_id: String, pub challenge: String, pub pid: u32, pub parent_pid: Option<u32> }
#[rustfmt::skip]
#[derive(Debug)]
pub enum FetchError { Unreachable, Invalid(String) }
#[rustfmt::skip]
pub enum Poll<T> { Pending, Ready(String, T), Rejected(String) }
#[rustfmt::skip]
pub fn probe_daemon_listening(port: u16) -> bool { std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(100)).is_ok() }
#[rustfmt::skip]
pub fn resolve_data_dir() -> Option<PathBuf> {
    for key in ["LOCKBAY_DATA_DIR", "HARNESS_DATA_DIR"] {
        if let Some(dir) = env::var_os(key).filter(|v| !v.is_empty()) { return Some(PathBuf::from(dir)); }
    }
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")).filter(|v| !v.is_empty())?;
    Some(PathBuf::from(home).join(".lockbay"))
}
#[rustfmt::skip]
pub fn parse_daemon_token(raw: &str) -> Option<String> { let token = raw.trim(); (!token.is_empty() && token.chars().all(|ch| ch.is_ascii_hexdigit())).then(|| token.to_owned()) }
#[rustfmt::skip]
pub fn token_at(dir: &Path) -> Option<String> { parse_daemon_token(&std::fs::read_to_string(dir.join("daemon.token")).ok()?) }
#[rustfmt::skip]
pub fn read_daemon_token() -> Option<String> { token_at(&resolve_data_dir()?) }
#[rustfmt::skip]
pub fn escape_js_string(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"), '"' => out.push_str("\\\""), '\n' => out.push_str("\\n"), '\r' => out.push_str("\\r"),
            c if c < '\x20' || c == '\u{2028}' || c == '\u{2029}' => out.push_str(&format!("\\u{:04x}", c as u32)),
            _ => out.push(ch),
        }
    }
    out
}
/// 构造仅驻留内存的 WebView 初始化脚本，严禁写入 localStorage 或 sessionStorage。
#[rustfmt::skip]
pub fn build_auth_init_script(token: Option<&str>, expected_parent_pid: Option<u32>, managed_by_shell: bool) -> String {
    let pid = expected_parent_pid.map(|pid| format!("window.__LOCKBAY_EXPECTED_PARENT_PID__ = {pid};")).unwrap_or_default();
    match token {
        Some(secret) => format!("{pid}window.__LOCKBAY_AUTH__ = Object.freeze({{ token: \"{}\", managedByShell: {managed_by_shell} }});window.dispatchEvent(new Event('lockbay-auth-ready'));", escape_js_string(secret)),
        None => format!("{pid}window.__LOCKBAY_AUTH__ = Object.freeze({{ managedByShell: {managed_by_shell} }});"),
    }
}
#[rustfmt::skip]
fn parse_hex(raw: &str) -> bool { (16..=128).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_hexdigit()) }
#[rustfmt::skip]
fn parse_pid(raw: &str, label: &str) -> Result<u32, String> {
    raw.parse::<u32>().ok().filter(|n| *n > 0).ok_or_else(|| format!("归属记录{label}非法"))
}
#[rustfmt::skip]
fn parse_parent(raw: &str) -> Result<Option<u32>, String> { if raw == "none" { Ok(None) } else { parse_pid(raw, "父 PID").map(Some) } }
#[rustfmt::skip]
pub fn parse_ownership(raw: &str) -> Result<OwnershipProof, String> {
    let p: Vec<&str> = raw.split_whitespace().collect();
    if p.len() != 6 || p[0] != "lockbay-ownership-v2" || !parse_hex(p[1]) || !parse_hex(p[2]) || !parse_hex(p[3]) { return Err("归属记录协议版本或标识非法".into()); }
    Ok(OwnershipProof { instance_id: p[1].into(), challenge: p[2].into(), shutdown_secret: p[3].into(), pid: parse_pid(p[4], " PID")?, parent_pid: parse_parent(p[5])? })
}
#[rustfmt::skip]
pub fn parse_challenge(raw: &str) -> Result<OwnershipChallenge, String> {
    let p: Vec<&str> = raw.split_whitespace().collect();
    if p.len() != 5 || p[0] != "lockbay-challenge-v2" || !parse_hex(p[1]) || !parse_hex(p[2]) { return Err("归属挑战协议版本或标识非法".into()); }
    Ok(OwnershipChallenge { instance_id: p[1].into(), challenge: p[2].into(), pid: parse_pid(p[3], " PID")?, parent_pid: parse_parent(p[4])? })
}
#[rustfmt::skip]
fn read_ownership(path: &Path) -> Result<OwnershipProof, String> { parse_ownership(&std::fs::read_to_string(path).map_err(|_| "无法读取私有归属记录".to_string())?) }
/// 比对挑战与私有记录的四项公开归属字段；绝不涉及也不回传 shutdown_secret。
#[rustfmt::skip]
pub fn verify_challenge(response: &OwnershipChallenge, record: &OwnershipProof, parent_pid: Option<u32>, child_pid: Option<u32>) -> Result<(), String> {
    if response.instance_id != record.instance_id || response.challenge != record.challenge || response.pid != record.pid || response.parent_pid != record.parent_pid { return Err("后端归属挑战与私有记录不一致".into()); }
    match (parent_pid, child_pid) {
        (Some(parent), Some(child)) if (response.parent_pid, response.pid) == (Some(parent), child) => Ok(()),
        (None, None) if response.parent_pid.is_none() => Ok(()),
        (Some(_), _) => Err("自启后端 PID 或父 PID 与预期不符".into()),
        _ => Err("后端端口已被其他桌面实例占用".into()),
    }
}
#[rustfmt::skip]
fn bad(msg: &str) -> FetchError { FetchError::Invalid(msg.into()) }
#[rustfmt::skip]
fn parse_reply(buf: &[u8]) -> Result<Option<(u16, String)>, FetchError> {
    let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") else { return if buf.len() > MAX_HEAD { Err(bad("响应头超限")) } else { Ok(None) }; };
    if pos > MAX_HEAD { return Err(bad("响应头超限")); }
    let head = std::str::from_utf8(&buf[..pos]).map_err(|_| bad("响应头非 UTF-8"))?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next().ok_or_else(|| bad("HTTP 状态行非法"))?;
    let rest = status_line.strip_prefix("HTTP/1.1 ").ok_or_else(|| bad("HTTP 状态行非法"))?;
    if rest.len() < 3 || rest.as_bytes().get(3).is_some_and(|b| *b != b' ') { return Err(bad("HTTP 状态行非法")); }
    let code = rest[..3].parse::<u16>().ok().filter(|c| (100..=599).contains(c)).ok_or_else(|| bad("HTTP 状态行非法"))?;
    let mut length: Option<usize> = None;
    for line in lines {
        let (name, value) = line.split_once(':').ok_or_else(|| bad("HTTP 响应头非法"))?;
        let name = name.trim().to_ascii_lowercase();
        if name == "transfer-encoding" { return Err(bad("不支持分块传输响应")); }
        if name == "content-length" {
            let n: usize = value.trim().parse().map_err(|_| bad("Content-Length 非法"))?;
            if n > MAX_BODY || length.replace(n).is_some() { return Err(bad("Content-Length 非法或超限")); }
        }
    }
    let end = pos + 4 + length.ok_or_else(|| bad("缺少 Content-Length"))?;
    if buf.len() < end { return Ok(None); }
    if buf.len() > end { return Err(bad("HTTP 响应存在尾随数据")); }
    let body = std::str::from_utf8(&buf[pos + 4..end]).map_err(|_| bad("响应体非 UTF-8"))?;
    Ok(Some((code, body.to_owned())))
}
/// connect、write、read 全程共享同一总截止时间。
#[rustfmt::skip]
fn exchange(port: u16, request: &str, timeout: Duration) -> Result<(u16, String), FetchError> {
    let deadline = Instant::now() + timeout;
    let remaining = || deadline.saturating_duration_since(Instant::now());
    let addr = ([127, 0, 0, 1], port).into();
    let left = remaining();
    if left.is_zero() { return Err(bad("私有握手总时限已耗尽")); }
    let mut stream = std::net::TcpStream::connect_timeout(&addr, left).map_err(|_| FetchError::Unreachable)?;
    let left = remaining();
    if left.is_zero() { return Err(bad("私有握手总时限已耗尽")); }
    stream.set_write_timeout(Some(left)).map_err(|_| bad("设置写超时失败"))?;
    stream.write_all(request.as_bytes()).map_err(|_| bad("发送握手请求失败"))?;
    let (mut buf, mut chunk) = (Vec::new(), [0u8; 256]);
    loop {
        if let Some(done) = parse_reply(&buf)? { return Ok(done); }
        let left = remaining();
        if left.is_zero() { return Err(bad("私有握手响应超时")); }
        stream.set_read_timeout(Some(left)).map_err(|_| bad("设置读超时失败"))?;
        match stream.read(&mut chunk) {
            Ok(0) => return Err(bad("私有握手响应不完整")),
            Ok(n) => { buf.extend_from_slice(&chunk[..n]); if buf.len() > MAX_TOTAL { return Err(bad("私有握手响应超限")); } }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => return Err(bad("读取私有握手响应超时或失败")),
        }
    }
}
/// 仅以无凭据 GET 获取实例归属挑战，绝不附带 Bearer 或 Authorization 头。
#[rustfmt::skip]
pub fn fetch_challenge(port: u16, timeout: Duration) -> Result<OwnershipChallenge, FetchError> {
    let request = format!("GET /api/internal/ownership-challenge HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    let (status, body) = exchange(port, &request, timeout)?;
    if status != 200 { return Err(bad("归属挑战返回非 200 状态")); }
    parse_challenge(&body).map_err(FetchError::Invalid)
}
#[rustfmt::skip]
pub fn managed_probe(dir: &Path, port: u16, parent_pid: u32, child_pid: u32, previous: Option<&str>) -> Poll<OwnershipProof> {
    let response = match fetch_challenge(port, PROBE_TIMEOUT) {
        Ok(value) => value,
        Err(FetchError::Unreachable) => return Poll::Pending,
        Err(FetchError::Invalid(reason)) => return Poll::Rejected(reason),
    };
    let record = match read_ownership(&dir.join("daemon.ownership")) { Ok(value) => value, Err(reason) => return Poll::Rejected(reason) };
    if let Err(reason) = verify_challenge(&response, &record, Some(parent_pid), Some(child_pid)) { return Poll::Rejected(reason); }
    match token_at(dir) {
        Some(token) if Some(token.as_str()) != previous => Poll::Ready(token, record),
        Some(_) => Poll::Rejected("后端控制面令牌未完成轮换".into()),
        None => Poll::Rejected("已验证后端缺少控制面令牌".into()),
    }
}
#[rustfmt::skip]
pub fn external_ready(dir: &Path, port: u16) -> Result<(String, OwnershipChallenge), String> {
    let response = fetch_challenge(port, PROBE_TIMEOUT).map_err(|err| match err { FetchError::Unreachable => "无法连接本地后端端口".to_string(), FetchError::Invalid(reason) => reason })?;
    let record = read_ownership(&dir.join("daemon.ownership"))?;
    verify_challenge(&response, &record, None, None)?;
    Ok((token_at(dir).ok_or("外部后端缺少控制面令牌")?, response))
}
#[rustfmt::skip]
pub fn wait_for_probe<T>(previous: Option<&str>, timeout: Duration, mut probe: impl FnMut() -> Poll<T>, terminated: impl Fn() -> bool, complete: impl FnOnce(Result<(String, Option<T>), String>)) {
    let deadline = Instant::now() + timeout;
    while !terminated() {
        let step = probe();
        if terminated() { return; }
        match step {
            Poll::Ready(token, value) if Some(token.as_str()) != previous => return complete(Ok((token, Some(value)))),
            Poll::Rejected(reason) => return complete(Err(reason)),
            Poll::Pending | Poll::Ready(_, _) => {}
        }
        if Instant::now() >= deadline { return complete(Err("等待本地后端监听并完成归属握手超时".into())); }
        thread::sleep(Duration::from_millis(50).min(deadline.saturating_duration_since(Instant::now())));
    }
}
#[rustfmt::skip]
struct JsonCursor<'a> { s: &'a [u8], i: usize }
#[rustfmt::skip]
impl<'a> JsonCursor<'a> {
    fn ws(&mut self) { while self.s.get(self.i).is_some_and(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n')) { self.i += 1; } }
    fn peek(&self) -> Option<u8> { self.s.get(self.i).copied() }
    fn eat(&mut self, expected: u8) -> bool { if self.peek() == Some(expected) { self.i += 1; true } else { false } }
    fn string(&mut self) -> Option<String> {
        if !self.eat(b'"') { return None; }
        let start = self.i;
        while let Some(b) = self.peek() {
            if b == b'"' { let raw = &self.s[start..self.i]; self.i += 1; return std::str::from_utf8(raw).ok().map(str::to_owned); }
            if !(0x20..=0x7e).contains(&b) || b == b'\\' { return None; }
            self.i += 1;
        }
        None
    }
    fn u32(&mut self) -> Option<u32> { let start = self.i; while self.peek().is_some_and(|b| b.is_ascii_digit()) { self.i += 1; } let raw = &self.s[start..self.i]; if raw.len() > 1 && raw[0] == b'0' { return None; } std::str::from_utf8(raw).ok()?.parse::<u32>().ok() }
    fn bool(&mut self) -> Option<bool> { if self.s[self.i..].starts_with(b"true") { self.i += 4; Some(true) } else if self.s[self.i..].starts_with(b"false") { self.i += 5; Some(false) } else { None } }
}
/// 严格解析 200 JSON 回执：仅接受 accepted==true 且 pid、instance_id 与本次持有 child 匹配。
#[rustfmt::skip]
pub fn parse_shutdown_receipt(body: &str, child_pid: u32, instance_id: &str) -> bool {
    let mut c = JsonCursor { s: body.as_bytes(), i: 0 };
    c.ws(); if !c.eat(b'{') { return false; }
    let (mut accepted, mut pid, mut inst) = (None::<bool>, None::<u32>, None::<String>);
    c.ws(); if c.peek() == Some(b'}') { return false; }
    loop {
        c.ws(); let Some(key) = c.string() else { return false; };
        c.ws(); if !c.eat(b':') { return false; }
        c.ws();
        match key.as_str() {
            "accepted" if accepted.is_none() => { accepted = c.bool(); if accepted.is_none() { return false; } }
            "pid" if pid.is_none() => { pid = c.u32(); if pid.is_none() { return false; } }
            "instance_id" if inst.is_none() => { inst = c.string(); if inst.is_none() { return false; } }
            _ => return false,
        }
        c.ws(); if c.eat(b',') { continue; }
        if c.eat(b'}') { break; }
        return false;
    }
    c.ws();
    c.i == c.s.len() && accepted == Some(true) && pid == Some(child_pid) && inst.as_deref() == Some(instance_id)
}
/// 向受管后端发送 v2 私有关闭信号；仅在父 PID、实例与私有 shutdown_secret 匹配且回执对齐时返回 true。
#[rustfmt::skip]
pub fn request_managed_shutdown(port: u16, proof: &OwnershipProof, parent_pid: u32, child_pid: u32, timeout: Duration) -> bool {
    let body = format!("lockbay-shutdown-v2 {} {} {}", parent_pid, proof.instance_id, proof.shutdown_secret);
    let request = format!("POST /api/internal/managed-shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    matches!(exchange(port, &request, timeout), Ok((200, reply)) if parse_shutdown_receipt(&reply, child_pid, &proof.instance_id))
}
#[cfg(test)]
#[path = "../tests/bootstrap.rs"]
mod tests;
