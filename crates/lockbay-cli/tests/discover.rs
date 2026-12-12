use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    process::{Command, Output},
    thread,
};
type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn run(status: u16, body: &str) -> Result<Output> {
    let body = body.to_owned();
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let origin = format!("http://{}", listener.local_addr()?);
    let server = thread::spawn(move || -> std::io::Result<()> {
        let (mut conn, _) = listener.accept()?;
        let mut headers = String::new();
        let mut reader = BufReader::new(&conn);
        while reader.read_line(&mut headers)? > 0 && !headers.ends_with("\r\n\r\n") {}
        let headers = headers.to_ascii_lowercase();
        assert!(headers.starts_with("get /api/agents/discover http/1.1"));
        assert!(headers.contains("authorization: bearer test-only"));
        assert!(headers.contains("x-lockbay-client: desktop-ui"));
        write!(
            conn,
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    });
    let result = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args(["--api-url", &origin, "discover"])
        .env("LOCKBAY_TOKEN", "test-only")
        .output()?;
    server.join().map_err(|_| "server failed")??;
    Ok(result)
}
#[test]
fn discover_all_unavailable_and_redaction() -> Result {
    let valid = r#"{"agents":[{"id":"claude","preset_id":"claude","source":"builtin","available":false},{"id":"codex","preset_id":"codex","source":"builtin","available":false},{"id":"gemini","preset_id":"gemini","source":"builtin","available":false}]}"#;
    let accepted = run(200, valid)?;
    assert_eq!(accepted.status.code(), Some(0));
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&accepted.stdout)?,
        serde_json::from_str::<serde_json::Value>(valid)?
    );
    let rejected = run(200, r#"{"agents":[],"token":"sentinel"}"#)?;
    assert_eq!(rejected.status.code(), Some(1));
    assert!(rejected.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&rejected.stderr).contains("sentinel"));
    Ok(())
}

#[test]
fn reject_wrong_shapes_status_order_and_duplicate_keys() -> Result {
    let ids = ["claude", "codex", "gemini"];
    let mut agents = ids
        .map(|id| serde_json::json!({"id":id,"preset_id":id,"source":"builtin","available":false}));
    let valid = serde_json::json!({"agents":agents}).to_string();
    let sequence = serde_json::json!([agents]).to_string();
    let values = ids.map(|id| serde_json::json!([id, id, "builtin", false]));
    agents.reverse();
    for (status, body) in [
        (200, sequence),
        (200, serde_json::json!({"agents":values}).to_string()),
        (201, valid.clone()),
        (200, serde_json::json!({"agents":agents}).to_string()),
        (
            200,
            valid.replacen("\"agents\":", "\"agents\":[],\"agents\":", 1),
        ),
        (
            200,
            valid.replacen("\"id\":", "\"id\":\"claude\",\"id\":", 1),
        ),
    ] {
        let output = run(status, &body)?;
        assert_eq!(output.status.code(), Some(1), "{status}: {body}");
        assert!(output.stdout.is_empty());
    }
    Ok(())
}

#[test]
fn usage_is_redacted_but_help_and_version_work() -> Result {
    let bad = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args(["discover", "SYNTHETIC-SENTINEL"])
        .output()?;
    assert_eq!(bad.status.code(), Some(2));
    assert!(bad.stdout.is_empty());
    assert_eq!(
        String::from_utf8(bad.stderr)?.trim(),
        "Invalid usage. Run lockbay --help."
    );
    for flag in ["--help", "--version"] {
        let result = Command::new(env!("CARGO_BIN_EXE_lockbay"))
            .arg(flag)
            .output()?;
        assert!(result.status.success() && !result.stdout.is_empty());
    }
    Ok(())
}
