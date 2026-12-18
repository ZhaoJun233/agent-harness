use super::{
    build_auth_init_script, escape_js_string, external_ready, fetch_challenge, managed_probe,
    parse_challenge, parse_daemon_token, parse_ownership, parse_shutdown_receipt,
    request_managed_shutdown, verify_challenge, wait_for_probe, FetchError, OwnershipProof, Poll,
};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const INSTANCE_A: &str = "11112222333344445555666677778888";
const CHALLENGE_A: &str = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const SECRET_A: &str = "fedcba9876543210abcdef0123456789fedcba9876543210abcdef0123456789";
const INSTANCE_B: &str = "99998888777766665555444433332222";
const CHALLENGE_B: &str = "0f0f1e1e2d2d3c3c4b4b5a5a696978780f0f1e1e2d2d3c3c4b4b5a5a69697878";
const SECRET_B: &str = "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
const TOKEN_NEW: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const TOKEN_OLD: &str = "0000000000000000000000000000000000000000000000000000000000000000";
static DIR_SEQ: AtomicU64 = AtomicU64::new(0);

enum Behavior {
    Reply { bytes: Vec<u8>, split: bool },
    Stall { ms: u64 },
    PartialThenStall { ms: u64 },
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lockbay-bee2-{tag}-{}-{}",
        std::process::id(),
        DIR_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn parent_text(parent: Option<u32>) -> String {
    parent.map_or_else(|| "none".to_string(), |pid| pid.to_string())
}

fn proof_text(
    instance: &str,
    challenge: &str,
    secret: &str,
    pid: u32,
    parent: Option<u32>,
) -> String {
    format!(
        "lockbay-ownership-v2 {instance} {challenge} {secret} {pid} {}",
        parent_text(parent)
    )
}

fn challenge_text(instance: &str, challenge: &str, pid: u32, parent: Option<u32>) -> String {
    format!(
        "lockbay-challenge-v2 {instance} {challenge} {pid} {}",
        parent_text(parent)
    )
}

fn proof(
    instance: &str,
    challenge: &str,
    secret: &str,
    pid: u32,
    parent: Option<u32>,
) -> OwnershipProof {
    parse_ownership(&proof_text(instance, challenge, secret, pid, parent)).expect("fixture proof")
}

fn write_dir_state(dir: &Path, ownership: &str, token: &str) {
    fs::write(dir.join("daemon.ownership"), ownership).expect("write ownership");
    fs::write(dir.join("daemon.token"), token).expect("write token");
}

fn http_reply(status: &str, body: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn raw_reply(status: &str, headers: &str, body: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\n{headers}\r\n\r\n{body}").into_bytes()
}

fn read_request(stream: &mut TcpStream) -> Vec<u8> {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 512];
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..pos]).to_ascii_lowercase();
            let len = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .and_then(|value| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if buf.len() >= pos + 4 + len {
                break;
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    buf
}

fn spawn_server(behavior: Behavior) -> (u16, Arc<Mutex<Vec<u8>>>, JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind fake server");
    let port = listener.local_addr().expect("local addr").port();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&captured);
    let handle = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let request = read_request(&mut stream);
            if let Ok(mut slot) = sink.lock() {
                *slot = request;
            }
            match behavior {
                Behavior::Reply { bytes, split } => {
                    if split {
                        for byte in bytes {
                            if stream.write_all(&[byte]).is_err() {
                                break;
                            }
                            let _ = stream.flush();
                            thread::sleep(Duration::from_millis(1));
                        }
                    } else {
                        let _ = stream.write_all(&bytes);
                    }
                }
                Behavior::Stall { ms } => thread::sleep(Duration::from_millis(ms)),
                Behavior::PartialThenStall { ms } => {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n");
                    let _ = stream.flush();
                    thread::sleep(Duration::from_millis(ms));
                }
            }
        }
    });
    (port, captured, handle)
}

fn assert_no_bearer(captured: &Mutex<Vec<u8>>) {
    let raw = captured.lock().expect("captured lock");
    let text = String::from_utf8_lossy(&raw).to_ascii_lowercase();
    assert!(
        !text.contains("authorization"),
        "request leaked Authorization: {text}"
    );
    assert!(!text.contains("bearer"), "request leaked Bearer: {text}");
}

fn assert_no_secret(captured: &Mutex<Vec<u8>>, secret: &str) {
    let raw = captured.lock().expect("captured lock");
    let text = String::from_utf8_lossy(&raw);
    assert!(
        !text.contains(secret),
        "request leaked shutdown secret: {text}"
    );
}

fn assert_request_line(captured: &Mutex<Vec<u8>>, line: &str) {
    let raw = captured.lock().expect("captured lock");
    let text = String::from_utf8_lossy(&raw);
    assert!(text.starts_with(line), "unexpected request: {text}");
}

#[test]
fn delivers_only_the_delayed_rotated_token() {
    let mut probes = [
        Poll::Pending,
        Poll::Ready("dead".into(), ()),
        Poll::Ready("beef".into(), ()),
    ]
    .into_iter();
    let mut result = None;
    wait_for_probe(
        Some("dead"),
        Duration::from_secs(2),
        || probes.next().expect("probe sequence"),
        || false,
        |token| result = Some(token),
    );
    let token = result.expect("completed").expect("rotated token");
    assert_eq!(token.0, "beef");
    assert_eq!(token.1, Some(()));
}

#[test]
fn reports_timeout_when_token_never_rotates() {
    let mut result = None;
    wait_for_probe(
        Some("dead"),
        Duration::from_millis(60),
        || Poll::Ready("dead".into(), ()),
        || false,
        |token| result = Some(token),
    );
    assert!(matches!(result, Some(Err(_))));
}

#[test]
fn stops_without_overwriting_an_early_exit() {
    let probe = || -> Poll<()> { panic!("probed after exit") };
    let complete = |_| panic!("completed after exit");
    wait_for_probe::<()>(None, Duration::from_secs(1), probe, || true, complete);
}

#[test]
fn escapes_control_and_line_separator_chars() {
    let escaped = escape_js_string("a\\b\"c\n\r\x00\x1f\u{2028}\u{2029}");
    let expected = concat!(r#"a\\b\"c\n\r\u0000\u001f"#, "\\", "u2028", "\\", "u2029");
    assert_eq!(escaped, expected);
}

#[test]
fn validates_ascii_hex_daemon_tokens() {
    assert_eq!(
        parse_daemon_token("  deadBEEF0123  ").as_deref(),
        Some("deadBEEF0123")
    );
    assert!(parse_daemon_token("").is_none());
    assert!(parse_daemon_token("   ").is_none());
    assert!(parse_daemon_token("abc\"+alert(1)").is_none());
    assert!(parse_daemon_token("012345g").is_none());
}

#[test]
fn auth_script_injects_parent_pid_without_storage_writes() {
    let script = build_auth_init_script(Some("deadbeef"), Some(4242), true);
    assert!(script.contains("window.__LOCKBAY_EXPECTED_PARENT_PID__ = 4242;"));
    assert!(script.contains("managedByShell: true"));
    assert!(script.contains("token: \"deadbeef\""));
    assert!(script.contains("lockbay-auth-ready"));
    assert!(!script.contains("localStorage") && !script.contains("sessionStorage"));
}

#[test]
fn parse_ownership_rejects_malformed_records() {
    let ok = proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 10, Some(20));
    assert_eq!(
        parse_ownership(&ok).expect("v2 record").shutdown_secret,
        SECRET_A
    );
    assert!(parse_ownership(&proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 10, None)).is_ok());
    for bad in [
        String::new(),
        format!("lockbay-ownership-v1 {INSTANCE_A} {CHALLENGE_A} {SECRET_A} 10 none"),
        challenge_text(INSTANCE_A, CHALLENGE_A, 10, None),
        format!("lockbay-ownership-v2 {INSTANCE_A} {CHALLENGE_A} {SECRET_A} 10"),
        format!("lockbay-ownership-v2 {INSTANCE_A} {CHALLENGE_A} {SECRET_A} 10 none extra"),
        format!("lockbay-ownership-v2 short {CHALLENGE_A} {SECRET_A} 10 none"),
        format!("lockbay-ownership-v2 {INSTANCE_A} short {SECRET_A} 10 none"),
        format!("lockbay-ownership-v2 {INSTANCE_A} {CHALLENGE_A} zz 10 none"),
        format!("lockbay-ownership-v2 {INSTANCE_A} {CHALLENGE_A} {SECRET_A} 0 none"),
        format!("lockbay-ownership-v2 {INSTANCE_A} {CHALLENGE_A} {SECRET_A} 10 0"),
        format!("lockbay-ownership-v2 {INSTANCE_A} {CHALLENGE_A} {SECRET_A} 10 abc"),
    ] {
        assert!(parse_ownership(&bad).is_err(), "accepted malformed: {bad}");
    }
}

#[test]
fn parse_challenge_requires_v2_five_segments_without_secret() {
    let ok = challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(7777));
    assert!(!ok.contains(SECRET_A));
    let parsed = parse_challenge(&ok).expect("v2 challenge");
    assert_eq!(
        (
            parsed.instance_id.as_str(),
            parsed.challenge.as_str(),
            parsed.pid,
            parsed.parent_pid
        ),
        (INSTANCE_A, CHALLENGE_A, 4242, Some(7777))
    );
    for bad in [
        String::new(),
        proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777)),
        format!("lockbay-challenge-v1 {INSTANCE_A} {CHALLENGE_A} 4242 7777"),
        format!("lockbay-challenge-v2 {INSTANCE_A} {CHALLENGE_A} 4242"),
        format!("lockbay-challenge-v2 {INSTANCE_A} {CHALLENGE_A} 4242 7777 extra"),
        format!("lockbay-challenge-v2 {INSTANCE_A} short 4242 7777"),
        format!("lockbay-challenge-v2 {INSTANCE_A} zz 4242 7777"),
        format!("lockbay-challenge-v2 {INSTANCE_A} {CHALLENGE_A} 0 7777"),
    ] {
        assert!(parse_challenge(&bad).is_err(), "accepted malformed: {bad}");
    }
}

#[test]
fn page_url_origin_whitelist_blocks_external_pages() {
    for allowed in [
        "tauri://localhost",
        "tauri://localhost/",
        "http://tauri.localhost",
        "https://tauri.localhost/index.html",
    ] {
        assert!(
            super::super::is_allowed_page_url(allowed, false),
            "{allowed}"
        );
    }
    for denied in [
        "https://evil.example/",
        "http://localhost",
        "http://localhost:1420",
        "tauri://localhost.evil.example/",
        "tauri://evil@localhost/",
        "file:///C:/index.html",
        "javascript:alert(1)",
        "http://tauri.localhost:8080/",
        "tauri://localhost:1234/",
    ] {
        assert!(
            !super::super::is_allowed_page_url(denied, false),
            "{denied}"
        );
    }
    for allowed in ["http://localhost:1420/", "http://127.0.0.1:1420/index.html"] {
        assert!(
            super::super::is_allowed_page_url(allowed, true),
            "{allowed}"
        );
    }
    for denied in [
        "https://evil.example/",
        "http://localhost.evil.example/",
        "tauri://localhost/",
    ] {
        assert!(!super::super::is_allowed_page_url(denied, true), "{denied}");
    }
}

#[test]
fn terminated_issue_script_clears_token_and_parent_pid() {
    let script = super::super::issue_script("lost", true, true);
    assert!(script.contains("delete window.__LOCKBAY_EXPECTED_PARENT_PID__;"));
    assert!(script.contains("window.__LOCKBAY_AUTH__ = Object.freeze({ managedByShell: true });"));
    assert!(script.contains("window.__LOCKBAY_DAEMON_TERMINATED__ = true;"));
    assert!(!script.contains("token"));
    assert!(!script.contains("4242"));
    let clear = super::super::clear_credentials_script(false);
    assert!(clear.contains("delete window.__LOCKBAY_EXPECTED_PARENT_PID__;"));
    assert!(clear.contains("managedByShell: false"));
    assert!(!clear.contains("token"));
}

#[test]
fn managed_handshake_verifies_private_record_and_never_sends_bearer() {
    let dir = temp_dir("managed-ok");
    let record = proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777));
    write_dir_state(&dir, &record, TOKEN_NEW);
    let body = challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(7777));
    assert!(!body.contains(SECRET_A));
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &body),
        split: false,
    });
    let outcome = managed_probe(&dir, port, 7777, 4242, Some(TOKEN_OLD));
    handle.join().expect("server join");
    match outcome {
        Poll::Ready(token, response) => {
            assert_eq!(token, TOKEN_NEW);
            assert_eq!(response.shutdown_secret, SECRET_A);
            assert_eq!(response.challenge, CHALLENGE_A);
        }
        _ => panic!("expected verified managed probe"),
    }
    assert_request_line(&captured, "GET /api/internal/ownership-challenge HTTP/1.1");
    assert_no_bearer(&captured);
    assert_no_secret(&captured, SECRET_A);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn rejects_fake_service_with_same_public_health_fingerprint() {
    let dir = temp_dir("fake-health");
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777)),
        TOKEN_NEW,
    );
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", "{\"app\":\"lockbay\",\"status\":\"ok\"}"),
        split: false,
    });
    let outcome = managed_probe(&dir, port, 7777, 4242, Some(TOKEN_OLD));
    handle.join().expect("server join");
    assert!(matches!(outcome, Poll::Rejected(_)));
    assert_no_bearer(&captured);
    assert_no_secret(&captured, SECRET_A);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn rejects_mismatched_challenge_and_old_instance_record() {
    let dir = temp_dir("mismatch");
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777)),
        TOKEN_NEW,
    );
    let stale = challenge_text(INSTANCE_A, CHALLENGE_B, 4242, Some(7777));
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &stale),
        split: false,
    });
    let outcome = managed_probe(&dir, port, 7777, 4242, Some(TOKEN_OLD));
    handle.join().expect("server join");
    assert!(matches!(outcome, Poll::Rejected(_)));
    assert_no_bearer(&captured);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn rejects_challenge_leaking_ownership_record_or_secret() {
    let dir = temp_dir("leak");
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777)),
        TOKEN_NEW,
    );
    let leaked = proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777));
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &leaked),
        split: false,
    });
    let outcome = managed_probe(&dir, port, 7777, 4242, Some(TOKEN_OLD));
    handle.join().expect("server join");
    assert!(matches!(outcome, Poll::Rejected(_)));
    assert_no_bearer(&captured);
    assert_no_secret(&captured, SECRET_A);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn rejects_wrong_child_or_parent_pid() {
    let record = proof(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777));
    let response = parse_challenge(&challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(7777)))
        .expect("challenge");
    assert!(verify_challenge(&response, &record, Some(7777), Some(4242)).is_ok());
    assert!(verify_challenge(&response, &record, Some(8888), Some(4242)).is_err());
    assert!(verify_challenge(&response, &record, Some(7777), Some(9999)).is_err());
    // 另一桌面窗口自启的后端不能被外部复用。
    assert!(verify_challenge(&response, &record, None, None).is_err());
    let external = proof(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, None);
    let external_response =
        parse_challenge(&challenge_text(INSTANCE_A, CHALLENGE_A, 4242, None)).expect("external");
    assert!(verify_challenge(&external_response, &external, None, None).is_ok());
    assert!(verify_challenge(&external_response, &external, Some(7777), Some(4242)).is_err());
    // 私有记录与挑战的公开字段必须一致。
    let mismatched = proof(INSTANCE_A, CHALLENGE_B, SECRET_A, 4242, Some(7777));
    assert!(verify_challenge(&response, &mismatched, Some(7777), Some(4242)).is_err());
}

#[test]
fn rejects_unrotated_or_missing_token() {
    let dir = temp_dir("stale-token");
    let body = challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(7777));
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777)),
        TOKEN_OLD,
    );
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &body),
        split: false,
    });
    let outcome = managed_probe(&dir, port, 7777, 4242, Some(TOKEN_OLD));
    handle.join().expect("server join");
    assert!(matches!(outcome, Poll::Rejected(_)));
    assert_no_bearer(&captured);
    fs::remove_file(dir.join("daemon.token")).expect("remove token");
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &body),
        split: false,
    });
    let outcome = managed_probe(&dir, port, 7777, 4242, Some(TOKEN_OLD));
    handle.join().expect("server join");
    assert!(matches!(outcome, Poll::Rejected(_)));
    assert_no_bearer(&captured);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn handles_fragmented_tcp_response_byte_by_byte() {
    let dir = temp_dir("fragmented");
    let body = challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(7777));
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777)),
        TOKEN_NEW,
    );
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &body),
        split: true,
    });
    let response = fetch_challenge(port, Duration::from_secs(2)).expect("fragmented reply");
    handle.join().expect("server join");
    assert_eq!(response.instance_id, INSTANCE_A);
    assert_eq!(response.challenge, CHALLENGE_A);
    assert_eq!((response.pid, response.parent_pid), (4242, Some(7777)));
    assert_no_bearer(&captured);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn times_out_on_stalled_service_without_sending_bearer() {
    let (port, captured, handle) = spawn_server(Behavior::Stall { ms: 800 });
    let started = Instant::now();
    let outcome = fetch_challenge(port, Duration::from_millis(150));
    let elapsed = started.elapsed();
    handle.join().expect("server join");
    assert!(matches!(outcome, Err(FetchError::Invalid(_))));
    assert!(
        elapsed < Duration::from_millis(700),
        "timeout took {elapsed:?}"
    );
    assert_no_bearer(&captured);
}

#[test]
fn timeout_covers_whole_exchange_not_only_read_phase() {
    let (port, captured, handle) = spawn_server(Behavior::PartialThenStall { ms: 800 });
    let started = Instant::now();
    let outcome = fetch_challenge(port, Duration::from_millis(150));
    let elapsed = started.elapsed();
    handle.join().expect("server join");
    assert!(matches!(outcome, Err(FetchError::Invalid(_))));
    assert!(
        elapsed < Duration::from_millis(700),
        "shared deadline exceeded: {elapsed:?}"
    );
    assert_no_bearer(&captured);
}

#[test]
fn rejects_redirects_chunked_and_oversized_responses() {
    let cases = vec![
        raw_reply(
            "302 Found",
            "Location: http://127.0.0.1:1/\r\nContent-Length: 0",
            "",
        ),
        raw_reply("200 OK", "Transfer-Encoding: chunked\r\n", "0\r\n\r\n"),
        raw_reply(
            "200 OK",
            &format!("Content-Length: {}", super::MAX_BODY + 1),
            &"a".repeat(super::MAX_BODY + 1),
        ),
    ];
    for bytes in cases {
        let (port, captured, handle) = spawn_server(Behavior::Reply {
            bytes,
            split: false,
        });
        assert!(fetch_challenge(port, Duration::from_secs(1)).is_err());
        handle.join().expect("server join");
        assert_no_bearer(&captured);
    }
}

#[test]
fn rejects_abnormal_http_status_lines() {
    let body = challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(7777));
    let valid_tail = format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    for status_line in [
        "HTTP/1.0 200 OK",
        "HTTP/2 200 OK",
        "HTTP/1.1 200OK",
        "HTTP/1.1 20 OK",
        "HTTP/1.1 200\tOK",
        "HTTP/1.1 700 OK",
        "HTTP/1.1 abc OK",
        "garbage",
        "",
    ] {
        let bytes = format!("{status_line}\r\n{valid_tail}").into_bytes();
        let (port, captured, handle) = spawn_server(Behavior::Reply {
            bytes,
            split: false,
        });
        assert!(
            fetch_challenge(port, Duration::from_secs(1)).is_err(),
            "accepted status line: {status_line:?}"
        );
        handle.join().expect("server join");
        assert_no_bearer(&captured);
    }
}

#[test]
fn reload_rotates_private_record_and_invalidates_old_proof() {
    let old = proof(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777));
    let new = proof(INSTANCE_B, CHALLENGE_B, SECRET_B, 5555, Some(7777));
    let old_challenge =
        parse_challenge(&challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(7777))).expect("old");
    let new_challenge =
        parse_challenge(&challenge_text(INSTANCE_B, CHALLENGE_B, 5555, Some(7777))).expect("new");
    assert!(verify_challenge(&old_challenge, &new, Some(7777), Some(5555)).is_err());
    assert!(verify_challenge(&new_challenge, &new, Some(7777), Some(5555)).is_ok());
    let dir = temp_dir("reload");
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_B, CHALLENGE_B, SECRET_B, 5555, Some(7777)),
        TOKEN_NEW,
    );
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply(
            "200 OK",
            &challenge_text(INSTANCE_B, CHALLENGE_B, 5555, Some(7777)),
        ),
        split: false,
    });
    let outcome = managed_probe(&dir, port, 7777, 5555, Some(TOKEN_OLD));
    handle.join().expect("server join");
    assert!(
        matches!(outcome, Poll::Ready(ref token, ref p) if token == TOKEN_NEW && p.shutdown_secret == SECRET_B)
    );
    assert_no_bearer(&captured);
    let _ = fs::remove_dir_all(&dir);
    let _ = old;
}

#[test]
fn external_reuse_requires_matching_ownership_and_no_managed_parent() {
    let dir = temp_dir("external");
    let body = challenge_text(INSTANCE_A, CHALLENGE_A, 4242, None);
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, None),
        TOKEN_NEW,
    );
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &body),
        split: false,
    });
    let ready = external_ready(&dir, port).expect("trusted external reuse");
    handle.join().expect("server join");
    assert_eq!(ready.0, TOKEN_NEW);
    assert_eq!(
        (ready.1.instance_id.as_str(), ready.1.pid),
        (INSTANCE_A, 4242)
    );
    assert_no_bearer(&captured);
    assert_no_secret(&captured, SECRET_A);
    assert_request_line(&captured, "GET /api/internal/ownership-challenge HTTP/1.1");
    let owned = challenge_text(INSTANCE_A, CHALLENGE_A, 4242, Some(8888));
    write_dir_state(
        &dir,
        &proof_text(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(8888)),
        TOKEN_NEW,
    );
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &owned),
        split: false,
    });
    assert!(external_ready(&dir, port).is_err());
    handle.join().expect("server join");
    assert_no_bearer(&captured);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn managed_shutdown_sends_v2_secret_and_validates_receipt() {
    let proof = proof(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777));
    let receipt = format!("{{\"accepted\":true,\"pid\":4242,\"instance_id\":\"{INSTANCE_A}\"}}");
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &receipt),
        split: false,
    });
    assert!(request_managed_shutdown(
        port,
        &proof,
        7777,
        4242,
        Duration::from_secs(1)
    ));
    handle.join().expect("server join");
    assert_request_line(&captured, "POST /api/internal/managed-shutdown HTTP/1.1");
    let raw = String::from_utf8_lossy(&captured.lock().expect("captured")).to_string();
    assert!(raw.contains(&format!("lockbay-shutdown-v2 7777 {INSTANCE_A} {SECRET_A}")));
    assert!(!raw.contains("lockbay-shutdown-v1"));
    assert_no_bearer(&captured);
    let spaced =
        format!(" {{ \"instance_id\" : \"{INSTANCE_A}\", \"pid\": 4242, \"accepted\": true }} ");
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("200 OK", &spaced),
        split: false,
    });
    assert!(request_managed_shutdown(
        port,
        &proof,
        7777,
        4242,
        Duration::from_secs(1)
    ));
    handle.join().expect("server join");
    assert_no_bearer(&captured);
}

#[test]
fn managed_shutdown_rejects_mismatched_or_malformed_receipts() {
    let proof = proof(INSTANCE_A, CHALLENGE_A, SECRET_A, 4242, Some(7777));
    let bodies = [
        "lockbay-shutdown-accepted-v1".to_string(),
        "{\"accepted\":false,\"pid\":4242,\"instance_id\":\"11112222333344445555666677778888\"}"
            .to_string(),
        format!("{{\"accepted\":true,\"pid\":9999,\"instance_id\":\"{INSTANCE_A}\"}}"),
        "{\"accepted\":true,\"pid\":4242,\"instance_id\":\"99998888777766665555444433332222\"}"
            .to_string(),
        "{\"accepted\":true,\"pid\":4242}".to_string(),
        format!("{{\"accepted\":\"true\",\"pid\":4242,\"instance_id\":\"{INSTANCE_A}\"}}"),
        format!("{{\"accepted\":true,\"pid\":4242,\"instance_id\":\"{INSTANCE_A}\",\"extra\":1}}"),
        format!(
            "{{\"accepted\":true,\"accepted\":true,\"pid\":4242,\"instance_id\":\"{INSTANCE_A}\"}}"
        ),
        format!("{{\"accepted\":true,\"pid\":04242,\"instance_id\":\"{INSTANCE_A}\"}}"),
        format!("{{\"accepted\":true,\"pid\":00,\"instance_id\":\"{INSTANCE_A}\"}}"),
        format!("{{\"accepted\":true,\"pid\":4242,\"instance_id\":\"{INSTANCE_A}\"}} trailing"),
        format!("{{\"accepted\":true,\"pid\":4242,\"instance_id\":\"{INSTANCE_A}\""),
        String::new(),
    ];
    for body in bodies {
        let (port, captured, handle) = spawn_server(Behavior::Reply {
            bytes: http_reply("200 OK", &body),
            split: false,
        });
        assert!(
            !request_managed_shutdown(port, &proof, 7777, 4242, Duration::from_secs(1)),
            "accepted bad receipt: {body}"
        );
        handle.join().expect("server join");
        assert_no_bearer(&captured);
        assert_request_line(&captured, "POST /api/internal/managed-shutdown HTTP/1.1");
    }
    let (port, captured, handle) = spawn_server(Behavior::Reply {
        bytes: http_reply("403 Forbidden", "rejected"),
        split: false,
    });
    assert!(!request_managed_shutdown(
        port,
        &proof,
        7777,
        4242,
        Duration::from_secs(1)
    ));
    handle.join().expect("server join");
    assert_no_bearer(&captured);
    assert!(parse_shutdown_receipt(
        &format!("{{\"accepted\":true,\"pid\":4242,\"instance_id\":\"{INSTANCE_A}\"}}"),
        4242,
        INSTANCE_A
    ));
}
