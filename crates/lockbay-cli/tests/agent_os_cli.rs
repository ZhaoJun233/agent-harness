use serde_json::{Value, json};
use std::{
    error::Error,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    process::Command,
    thread,
};

type TestResult = Result<(), Box<dyn Error>>;
type ServerHandle = thread::JoinHandle<Result<CapturedReq, String>>;

struct CapturedReq {
    request_line: String,
    headers: String,
    body: String,
}

fn serve_once(status: u16, response_body: &str) -> Result<(String, ServerHandle), Box<dyn Error>> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let origin = format!("http://{}", listener.local_addr()?);
    let body_out = response_body.to_owned();
    let handle = thread::spawn(move || -> Result<CapturedReq, String> {
        let (mut conn, _) = listener.accept().map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(&conn);
        let mut request_line = String::new();
        reader
            .read_line(&mut request_line)
            .map_err(|e| e.to_string())?;
        let mut headers = String::new();
        let mut content_len = 0usize;
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
            if n == 0 || line == "\r\n" {
                break;
            }
            if let Some(val) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                content_len = val.trim().parse().unwrap_or(0);
            }
            headers.push_str(&line);
        }
        let mut buf = vec![0u8; content_len];
        if content_len > 0 {
            reader.read_exact(&mut buf).map_err(|e| e.to_string())?;
        }
        let body = String::from_utf8_lossy(&buf).into_owned();
        write!(
            conn,
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_out}",
            body_out.len()
        )
        .map_err(|e| e.to_string())?;
        Ok(CapturedReq {
            request_line: request_line.trim().to_owned(),
            headers: headers.to_ascii_lowercase(),
            body,
        })
    });
    Ok((origin, handle))
}

#[test]
fn goal_cli_subcommands_use_desktop_auth_and_output_pure_json() -> TestResult {
    let goal_resp = json!({
        "goal_id": "goal-1",
        "workspace_id": "ws-1",
        "model_name": "Claude Opus 4.6",
        "reasoning_effort": "high"
    })
    .to_string();
    let (origin, server) = serve_once(201, &goal_resp)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "goal",
            "create",
            "--workspace",
            "ws-1",
            "--title",
            "Ship Batch 1C",
            "--prompt",
            "Implement kernel",
            "--preset",
            "claude",
            "--model",
            "Claude Opus 4.6",
            "--reasoning-effort",
            "high",
            "--permission",
            "auto",
            "--isolation",
            "worktree",
            "--reference-dir",
            "../docs",
        ])
        .env("LOCKBAY_TOKEN", "desktop-secret")
        .output()?;
    assert!(
        out.status.success(),
        "{:?}",
        String::from_utf8_lossy(&out.stderr)
    );
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(req.request_line, "POST /api/workspaces/ws-1/goals HTTP/1.1");
    assert!(req.headers.contains("x-lockbay-client: desktop-ui"));
    assert!(req.headers.contains("authorization: bearer desktop-secret"));
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["model_name"], "Claude Opus 4.6");
    assert_eq!(sent["reasoning_effort"], "high");
    assert_eq!(sent["reference_dirs"], json!(["../docs"]));
    let parsed_stdout: Value = serde_json::from_slice(&out.stdout)?;
    assert_eq!(parsed_stdout["goal_id"], "goal-1");

    // list
    let (origin, server) = serve_once(200, "[]")?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args(["--api-url", &origin, "goal", "list", "--workspace", "ws-1"])
        .env("LOCKBAY_TOKEN", "desktop-secret")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(req.request_line, "GET /api/workspaces/ws-1/goals HTTP/1.1");
    assert_eq!(serde_json::from_slice::<Value>(&out.stdout)?, json!([]));

    // message
    let (origin, server) = serve_once(200, &goal_resp)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "goal",
            "message",
            "--workspace",
            "ws-1",
            "--goal",
            "goal-1",
            "--content",
            "continue",
        ])
        .env("LOCKBAY_TOKEN", "desktop-secret")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/workspaces/ws-1/goals/goal-1/message HTTP/1.1"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&req.body)?["content"],
        "continue"
    );

    // cancel
    let (origin, server) = serve_once(200, &goal_resp)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "goal",
            "cancel",
            "--workspace",
            "ws-1",
            "--goal",
            "goal-1",
        ])
        .env("LOCKBAY_TOKEN", "desktop-secret")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/workspaces/ws-1/goals/goal-1/cancel HTTP/1.1"
    );
    Ok(())
}

#[test]
fn kernel_cli_uses_proc_token_only_and_never_falls_back_to_desktop_token() -> TestResult {
    // Missing LOCKBAY_PROC_TOKEN must fail even when LOCKBAY_TOKEN is present.
    let bad = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args(["--api-url", "http://127.0.0.1:18420", "kernel", "reap"])
        .env_remove("LOCKBAY_PROC_TOKEN")
        .env("LOCKBAY_TOKEN", "desktop-secret")
        .env("LOCKBAY_PROCESS_ID", "proc-abc")
        .output()?;
    assert!(!bad.status.success());
    assert!(bad.stdout.is_empty());

    // skill read
    let (origin, server) = serve_once(200, r#"{"id":"lockbay.kernel","body":"guide"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "skill",
            "read",
            "lockbay.kernel",
        ])
        .env("LOCKBAY_TOKEN", "desktop-secret-must-not-be-used")
        .env("LOCKBAY_PROC_TOKEN", "lbp_proc_only")
        .env("LOCKBAY_PROCESS_ID", "proc-abc")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "GET /api/kernel/processes/proc-abc/skills/lockbay.kernel HTTP/1.1"
    );
    assert!(req.headers.contains("x-lockbay-client: agent-kernel"));
    assert!(req.headers.contains("authorization: bearer lbp_proc_only"));
    assert!(!req.headers.contains("desktop-secret"));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout)?["id"],
        "lockbay.kernel"
    );

    // mcp list
    let (origin, server) = serve_once(200, r#"[{"name":"ping","read_only":true}]"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "mcp",
            "list",
            "--server",
            "mock",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_proc_only")
        .env("LOCKBAY_PROCESS_ID", "proc-abc")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-abc/mcp/list HTTP/1.1"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&req.body)?["server_id"],
        "mock"
    );

    // mcp call
    let (origin, server) = serve_once(200, r#"{"ok":true}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "mcp",
            "call",
            "--server",
            "mock",
            "--tool",
            "ping",
            "--args-json",
            r#"{"k":1}"#,
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_proc_only")
        .env("LOCKBAY_PROCESS_ID", "proc-abc")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-abc/mcp/call HTTP/1.1"
    );
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["tool_name"], "ping");
    assert_eq!(sent["arguments"], json!({ "k": 1 }));

    // reap
    let (origin, server) = serve_once(200, r#"{"process_id":"proc-abc","state":"reaped"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "reap",
            "--summary",
            "all done",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_proc_only")
        .env("LOCKBAY_PROCESS_ID", "proc-abc")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-abc/reap HTTP/1.1"
    );
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["exit_summary"], "all done");
    assert_eq!(sent["failed"], false);
    Ok(())
}

#[test]
fn kernel_p2_cli_fork_probe_await_ask_reply_wire_contract() -> TestResult {
    // fork
    let (origin, server) = serve_once(201, r#"{"process_id":"proc-w1","kind":"worker"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "fork",
            "--prompt",
            "build module",
            "--preset",
            "claude",
            "--model",
            "Claude Opus 4.6",
            "--reasoning-effort",
            "high",
            "--summary-context",
            "goal summary",
        ])
        .env("LOCKBAY_TOKEN", "desktop-must-not-be-used")
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-root/fork HTTP/1.1"
    );
    assert!(req.headers.contains("x-lockbay-client: agent-kernel"));
    assert!(req.headers.contains("authorization: bearer lbp_root"));
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["prompt"], "build module");
    assert_eq!(sent["model_name"], "Claude Opus 4.6");
    assert_eq!(sent["reasoning_effort"], "high");
    assert_eq!(sent["summary_context"], "goal summary");
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout)?["process_id"],
        "proc-w1"
    );

    // probe
    let (origin, server) = serve_once(201, r#"{"process_id":"proc-p1","kind":"probe"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "probe",
            "--prompt",
            "inspect repo",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-root/probe HTTP/1.1"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&req.body)?["prompt"],
        "inspect repo"
    );

    // await
    let (origin, server) = serve_once(
        200,
        r#"{"completed":true,"timed_out":false,"processes":[]}"#,
    )?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "await",
            "--process",
            "proc-w1",
            "--process",
            "proc-p1",
            "--timeout-ms",
            "5000",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-root/await HTTP/1.1"
    );
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["process_ids"], json!(["proc-w1", "proc-p1"]));
    assert_eq!(sent["timeout_ms"], 5000);

    // ask
    let (origin, server) = serve_once(201, r#"{"ask_id":"ask-1","status":"OPEN"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "ask",
            "--question",
            "which port?",
            "--escalate",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_child")
        .env("LOCKBAY_PROCESS_ID", "proc-p1")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-p1/ask HTTP/1.1"
    );
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["question"], "which port?");
    assert_eq!(sent["escalate_to_user"], true);

    // reply (answer)
    let (origin, server) = serve_once(200, r#"{"ask_id":"ask-1","status":"ANSWERED"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "reply",
            "--ask-id",
            "ask-1",
            "--answer",
            "8080",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-root/reply HTTP/1.1"
    );
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["ask_id"], "ask-1");
    assert_eq!(sent["answer"], "8080");
    assert_eq!(sent["escalate_to_user"], false);

    // reply (escalate)
    let (origin, server) = serve_once(200, r#"{"ask_id":"ask-2","escalated_to_user":true}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "reply",
            "--ask-id",
            "ask-2",
            "--escalate",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["ask_id"], "ask-2");
    assert_eq!(sent["escalate_to_user"], true);
    Ok(())
}

#[test]
fn kernel_p2b_cli_review_verdict_merge_wire_contract() -> Result<(), Box<dyn Error>> {
    // review (worker target + verify_cmd)
    let (origin, server) = serve_once(201, r#"{"process_id":"proc-rev1","kind":"reviewer"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "review",
            "--target",
            "proc-w1",
            "--verify-cmd",
            "cargo test --quiet",
            "--preset",
            "codex",
            "--reasoning-effort",
            "high",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-root/review HTTP/1.1"
    );
    assert!(req.headers.contains("x-lockbay-client: agent-kernel"));
    assert!(req.headers.contains("authorization: bearer lbp_root"));
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["target_process_id"], "proc-w1");
    assert_eq!(sent["verify_cmd"], "cargo test --quiet");
    assert_eq!(sent["preset_id"], "codex");
    assert_eq!(sent["reasoning_effort"], "high");

    // review (goal-level omits target_process_id)
    let (origin, server) = serve_once(201, r#"{"process_id":"proc-rev2","kind":"reviewer"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args(["--api-url", &origin, "kernel", "review", "--target", "goal"])
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(out.status.success());
    let req = server.join().map_err(|_| "server panicked")??;
    let sent: Value = serde_json::from_str(&req.body)?;
    assert!(sent.get("target_process_id").is_none());

    // verdict (needs_fix + findings)
    let (origin, server) = serve_once(201, r#"{"verdict_id":"vrd-1","status":"NEEDS_FIX"}"#)?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "verdict",
            "--status",
            "needs_fix",
            "--summary",
            "Found bug",
            "--target",
            "proc-w1",
            "--findings-json",
            r#"[{"severity":"high","location":"src/lib.rs:10","message":"missing check"}]"#,
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_rev")
        .env("LOCKBAY_PROCESS_ID", "proc-rev1")
        .output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-rev1/verdict HTTP/1.1"
    );
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["status"], "needs_fix");
    assert_eq!(sent["summary"], "Found bug");
    assert_eq!(sent["target_process_id"], "proc-w1");
    assert_eq!(sent["findings"][0]["severity"], "high");

    // merge
    let (origin, server) = serve_once(
        200,
        r#"{"worker_process_id":"proc-w1","merged":true,"worktree_removed":true}"#,
    )?;
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            &origin,
            "kernel",
            "merge",
            "--worker",
            "proc-w1",
        ])
        .env("LOCKBAY_PROC_TOKEN", "lbp_root")
        .env("LOCKBAY_PROCESS_ID", "proc-root")
        .output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let req = server.join().map_err(|_| "server panicked")??;
    assert_eq!(
        req.request_line,
        "POST /api/kernel/processes/proc-root/merge HTTP/1.1"
    );
    let sent: Value = serde_json::from_str(&req.body)?;
    assert_eq!(sent["worker_process_id"], "proc-w1");
    let stdout_json: Value = serde_json::from_slice(&out.stdout)?;
    assert_eq!(stdout_json["merged"], true);
    assert_eq!(stdout_json["worktree_removed"], true);
    Ok(())
}

#[test]
fn process_context_never_falls_back_to_daemon_token_file() -> TestResult {
    let dir = std::env::temp_dir().join(format!("lockbay-cli-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("daemon.token"), "file-desktop-secret\n")?;
    let dir_arg = dir.to_string_lossy().into_owned();
    let out = Command::new(env!("CARGO_BIN_EXE_lockbay"))
        .args([
            "--api-url",
            "http://127.0.0.1:1",
            "--data-dir",
            &dir_arg,
            "goal",
            "list",
            "--workspace",
            "ws-1",
        ])
        .env_remove("LOCKBAY_TOKEN")
        .env_remove("HARNESS_API_URL")
        .env_remove("LOCKBAY_API_URL")
        .env("LOCKBAY_PROCESS_ID", "proc-child")
        .env("LOCKBAY_PROC_TOKEN", "lbp_child")
        .output()?;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("missing desktop daemon token"),
        "process context must not read daemon.token: {stderr}"
    );
    assert!(!stderr.contains("file-desktop-secret"));
    Ok(())
}

#[test]
fn residual_process_markers_and_blank_token_never_read_desktop_file() -> TestResult {
    let dir = std::env::temp_dir().join(format!("lockbay-cli-residual-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("daemon.token"), "residual-desktop-secret\n")?;
    let dir_arg = dir.to_string_lossy().into_owned();
    let variants: Vec<Vec<(&str, &str)>> = vec![
        vec![("LOCKBAY_PARENT_PROCESS_ID", "proc-parent")],
        vec![("LOCKBAY_GOAL_ID", "goal-fixture")],
        vec![("LOCKBAY_SKILLS_INDEX", "/tmp/skills.json")],
        vec![("LOCKBAY_PROC_TOKEN", "")],
        vec![("LOCKBAY_CLIENT_HEADER", "  agent-kernel  ")],
        vec![("HARNESS_CLIENT_HEADER", "AgEnT-KeRnEl")],
        vec![("LOCKBAY_WORKSPACE_ID", "ws-process")],
    ];
    for envs in variants {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_lockbay"));
        cmd.args([
            "--api-url",
            "http://127.0.0.1:1",
            "--data-dir",
            &dir_arg,
            "goal",
            "list",
            "--workspace",
            "ws-1",
        ])
        .env_remove("LOCKBAY_TOKEN")
        .env_remove("LOCKBAY_API_URL")
        .env_remove("HARNESS_API_URL")
        .env_remove("LOCKBAY_PROC_TOKEN")
        .env_remove("LOCKBAY_PROCESS_ID")
        .env_remove("LOCKBAY_PROCESS_KIND")
        .env_remove("LOCKBAY_PARENT_PROCESS_ID")
        .env_remove("LOCKBAY_GOAL_ID")
        .env_remove("LOCKBAY_SKILLS_INDEX")
        .env_remove("LOCKBAY_WORKSPACE_ID")
        .env_remove("LOCKBAY_CLIENT_HEADER")
        .env_remove("HARNESS_CLIENT_HEADER");
        for (k, v) in &envs {
            cmd.env(k, v);
        }
        let out = cmd.output()?;
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success(), "{envs:?} unexpectedly succeeded");
        assert!(
            stderr.contains("missing desktop daemon token"),
            "{envs:?} must not fall back to daemon.token: {stderr}"
        );
        assert!(!stderr.contains("residual-desktop-secret"), "{envs:?}");
    }
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}
