mod common;

use common::{Daemon, TestResult, init_repo, raw_http};
use serde_json::{Value, json};
use std::{
    error::Error,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tempfile::tempdir;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command as TokioCommand},
    time::{sleep, timeout},
};

fn find_python() -> Result<String, Box<dyn Error>> {
    for bin in ["python", "python3"] {
        if Command::new(bin)
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success())
        {
            return Ok(bin.into());
        }
    }
    Err("python executable not found".into())
}

fn posix_path(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn write_script(dir: &Path, name: &str, body: &str) -> Result<PathBuf, Box<dyn Error>> {
    let path = dir.join(name);
    fs::write(&path, body)?;
    Ok(path)
}

async fn wait_until<F, Fut>(mut check: F) -> Result<Value, Box<dyn Error>>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<Option<Value>, Box<dyn Error>>>,
{
    timeout(Duration::from_secs(20), async {
        loop {
            if let Some(value) = check().await? {
                return Ok(value);
            }
            sleep(Duration::from_millis(80)).await;
        }
    })
    .await?
}

fn log_lines(path: &Path) -> Result<Vec<Value>, Box<dyn Error>> {
    let raw = fs::read_to_string(path).unwrap_or_default();
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str::<Value>(line).map_err(|e| e.into()))
        .collect()
}

#[tokio::test]
async fn capability_fail_closed_and_permission_downgrade_rebuilds_root() -> TestResult {
    let python = find_python()?;
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    init_repo(&repo)?;
    let log = tmp.path().join("spawns.jsonl");
    let script = write_script(
        tmp.path(),
        "root.py",
        r#"import json, os, sys
log = sys.argv[1]
record = {
    "proc_id": os.environ.get("LOCKBAY_PROCESS_ID"),
    "token": os.environ.get("LOCKBAY_PROC_TOKEN"),
    "effort": os.environ.get("LOCKBAY_REASONING_EFFORT"),
    "path": os.environ.get("PATH", ""),
    "has_desktop_token": "LOCKBAY_TOKEN" in os.environ,
    "argv": sys.argv[2:],
}
with open(log, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(record) + "\n")
def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()
emit({"type": "assistant", "message": {"content": [{"type": "text", "text": "ready:" + record["proc_id"]}]}})
for raw in sys.stdin:
    line = raw.strip()
    if line == "ECHO":
        emit({"type": "assistant", "message": {"content": [{"type": "text", "text": "echo:" + record["proc_id"]}]}})
"#,
    )?;
    let custom_cmd = format!(
        "{python} -u \"{}\" \"{}\"",
        posix_path(&script),
        posix_path(&log)
    );
    let daemon = Daemon::start(&repo, &data).await?;
    let goals_url = format!("/api/workspaces/{}/goals", daemon.ws_id);

    // Unsupported capability combos fail closed before any process spawn.
    let ro_root = daemon
        .req(
            "POST",
            &goals_url,
            Some(json!({
                "title": "RO Root",
                "prompt": "hello-user-content-xyz",
                "preset_id": "claude",
                "custom_cmd": custom_cmd,
                "permission_mode": "auto",
                "isolation_mode": "shared_read_only"
            })),
            &[],
        )
        .await?;
    assert_eq!(ro_root.status, 400, "{}", ro_root.text);
    assert!(ro_root.text.contains("writable_role_read_only_isolation"));
    let bad_provider = daemon
        .req(
            "POST",
            &goals_url,
            Some(json!({
                "title": "Bad Provider",
                "prompt": "hi",
                "preset_id": "nope",
                "custom_cmd": custom_cmd
            })),
            &[],
        )
        .await?;
    assert_eq!(bad_provider.status, 400, "{}", bad_provider.text);
    assert!(
        !log.exists(),
        "no root may spawn for unsupported capabilities"
    );

    let created = daemon
        .req(
            "POST",
            &goals_url,
            Some(json!({
                "title": "Capability Goal",
                "prompt": "hello-user-content-xyz",
                "preset_id": "claude",
                "custom_cmd": custom_cmd,
                "permission_mode": "auto",
                "isolation_mode": "shared_read_write",
                "reasoning_effort": "high"
            })),
            &[],
        )
        .await?;
    assert_eq!(created.status, 201, "{}", created.text);
    let goal = created.json()?;
    let goal_id = goal["goal_id"]
        .as_str()
        .ok_or("missing goal_id")?
        .to_owned();
    let gen1_pid = goal["root_process_id"]
        .as_str()
        .ok_or("missing root_process_id")?
        .to_owned();
    let first = wait_until(|| async {
        let lines = log_lines(&log)?;
        Ok(lines.first().cloned())
    })
    .await?;
    assert_eq!(first["proc_id"], gen1_pid);
    assert_eq!(first["effort"], "high");
    assert_eq!(first["has_desktop_token"], false);
    assert!(first["token"].as_str().is_some_and(|t| !t.is_empty()));
    let argv_text = first["argv"].to_string();
    assert!(
        !argv_text.contains("hello-user-content-xyz"),
        "prompt must travel via stdin only: {argv_text}"
    );
    let expected_bin_dir = Path::new(env!("CARGO_BIN_EXE_lockbayd"))
        .parent()
        .ok_or("missing lockbayd parent")?;
    let sibling_name = if cfg!(windows) {
        "lockbay.exe"
    } else {
        "lockbay"
    };
    if expected_bin_dir.join(sibling_name).is_file() {
        let raw_path = first["path"].as_str().ok_or("missing path")?;
        let norm = |raw: &str| {
            if cfg!(windows) {
                raw.replace('/', "\\")
                    .trim_end_matches('\\')
                    .to_ascii_lowercase()
            } else {
                raw.trim_end_matches('/').to_owned()
            }
        };
        let expected = norm(&expected_bin_dir.to_string_lossy());
        let matches = raw_path
            .split(if cfg!(windows) { ';' } else { ':' })
            .filter(|entry| norm(entry) == expected)
            .count();
        assert_eq!(
            matches, 1,
            "trusted same-package dir must be merged into process-local PATH once; raw={raw_path}"
        );
    }

    // Downgrade permission + change effort: must take effect before next execution by rebuilding root.
    let patched = daemon
        .req(
            "PATCH",
            &format!(
                "/api/workspaces/{}/goals/{goal_id}/permission",
                daemon.ws_id
            ),
            Some(json!({ "permission_mode": "ask", "reasoning_effort": "xhigh" })),
            &[],
        )
        .await?;
    assert_eq!(patched.status, 200, "{}", patched.text);
    let patched_view = patched.json()?;
    assert_eq!(patched_view["permission_mode"], "ask");
    assert_eq!(patched_view["reasoning_effort"], "xhigh");
    let gen2_pid = patched_view["root_process_id"]
        .as_str()
        .ok_or("missing rebuilt root_process_id")?
        .to_owned();
    assert_ne!(
        gen2_pid, gen1_pid,
        "permission change must rebuild the root"
    );
    let second = wait_until(|| async {
        let lines = log_lines(&log)?;
        Ok(lines.get(1).cloned())
    })
    .await?;
    assert_eq!(second["proc_id"], gen2_pid);
    assert_eq!(second["effort"], "xhigh");

    // Derived escalation is rejected fail-closed with capability reason.
    let root_token = second["token"].as_str().ok_or("missing root token")?;
    let shell_probe = raw_http(
        "POST",
        &format!("{}/api/kernel/processes/{gen2_pid}/probe", daemon.origin),
        Some(&json!({ "prompt": "p", "preset_id": "shell", "custom_cmd": custom_cmd }).to_string()),
        &[
            ("x-lockbay-client", "agent-kernel"),
            ("authorization", &format!("Bearer {root_token}")),
        ],
    )
    .await?;
    assert_eq!(shell_probe.status, 403, "{}", shell_probe.text);
    assert!(shell_probe.text.contains("shell_preset_restricted_to_root"));
    let unverified_readonly_probe = raw_http(
        "POST",
        &format!("{}/api/kernel/processes/{gen2_pid}/probe", daemon.origin),
        Some(&json!({ "prompt": "p", "preset_id": "claude" }).to_string()),
        &[
            ("x-lockbay-client", "agent-kernel"),
            ("authorization", &format!("Bearer {root_token}")),
        ],
    )
    .await?;
    assert_eq!(
        unverified_readonly_probe.status, 403,
        "{}",
        unverified_readonly_probe.text
    );
    assert!(
        unverified_readonly_probe
            .text
            .contains("read_only_provider_unverified")
    );

    let cancelled = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals/{goal_id}/cancel", daemon.ws_id),
            None,
            &[],
        )
        .await?;
    assert_eq!(cancelled.status, 200);
    daemon.stop().await?;
    Ok(())
}

#[tokio::test]
async fn redaction_covers_all_channels_and_stderr_summary() -> TestResult {
    let python = find_python()?;
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    init_repo(&repo)?;
    let script = write_script(
        tmp.path(),
        "leaky.py",
        r#"import json, os, sys, urllib.request

pid = os.environ.get("LOCKBAY_PROCESS_ID", "")
token = os.environ.get("LOCKBAY_PROC_TOKEN", "")
api_url = os.environ.get("LOCKBAY_API_URL", "")

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

sys.stderr.write("Error: unauthorized API key Bearer stderrsecret-token\n")
sys.stderr.flush()
emit({
    "type": "assistant",
    "secret_field": "leaky-unknown",
    "message": {"content": [
        {"type": "text", "text": "hello Bearer supersecret123 and lbp_live_secret"},
        {"type": "tool_use", "id": "t1", "name": "read", "input": {"path": "a", "api_key": "nestedleak"}},
    ]},
})
emit({"type": "status", "context_pct": 12, "note": "ticket=tick123 token=paramsecret"})
sys.stdout.write("\x1b]0;window-title\x07raw Bearer rawsecret lbp_rawtoken\n")
sys.stdout.flush()
for raw in sys.stdin:
    line = raw.strip()
    if line == "REAP":
        payload = json.dumps({"exit_summary": "Bearer exitsecret", "failed": False}).encode()
        req = urllib.request.Request(
            api_url + "/api/kernel/processes/" + pid + "/reap",
            data=payload,
            headers={
                "X-Lockbay-Client": "agent-kernel",
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            urllib.request.urlopen(req, timeout=5).read()
        except Exception:
            pass
        sys.exit(0)
"#,
    )?;
    let custom_cmd = format!("{python} -u \"{}\"", posix_path(&script));
    let daemon = Daemon::start(&repo, &data).await?;
    let created = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Redaction",
                "prompt": "start",
                "preset_id": "claude",
                "custom_cmd": custom_cmd,
                "permission_mode": "auto",
                "isolation_mode": "shared_read_write",
                "context_threshold_pct": 100
            })),
            &[],
        )
        .await?;
    assert_eq!(created.status, 201, "{}", created.text);
    let goal = created.json()?;
    let goal_id = goal["goal_id"]
        .as_str()
        .ok_or("missing goal_id")?
        .to_owned();
    let root_pid = goal["root_process_id"]
        .as_str()
        .ok_or("missing root_process_id")?
        .to_owned();
    let transcript_url = format!(
        "/api/workspaces/{}/goals/{goal_id}/transcript?after_seq=0&limit=500",
        daemon.ws_id
    );
    let events = wait_until(|| async {
        let resp = daemon.req("GET", &transcript_url, None, &[]).await?;
        if resp.status != 200 {
            return Ok(None);
        }
        let list = resp.json()?;
        let arr = match list.as_array() {
            Some(arr) => arr,
            None => return Ok(None),
        };
        let saw_text = arr.iter().any(|ev| {
            ev["kind"] == "text"
                && ev["payload"]["text"]
                    .as_str()
                    .is_some_and(|s| s.contains("hello Bearer [REDACTED]"))
        });
        let saw_status = arr
            .iter()
            .any(|ev| ev["kind"] == "status" && ev["payload"]["note"].is_string());
        Ok((saw_text && saw_status).then_some(Value::Array(arr.clone())))
    })
    .await?;
    let events_text = events.to_string();
    for forbidden in [
        "supersecret123",
        "lbp_live_secret",
        "nestedleak",
        "leaky-unknown",
        "tick123",
        "paramsecret",
        "rawsecret",
        "lbp_rawtoken",
        "stderrsecret-token",
        "window-title",
    ] {
        assert!(
            !events_text.contains(forbidden),
            "transcript leaked {forbidden}: {events_text}"
        );
    }
    let arr = events.as_array().ok_or("events not array")?;
    let assistant = arr
        .iter()
        .find(|ev| ev["kind"] == "text")
        .ok_or("missing text event")?;
    assert!(assistant["payload"].get("secret_field").is_none());
    assert!(
        assistant["payload"]["text"]
            .as_str()
            .is_some_and(|s| s.contains("[REDACTED]"))
    );
    assert!(assistant["payload"]["input"]["api_key"].is_null());
    let note_ev = arr
        .iter()
        .find(|ev| ev["kind"] == "status" && ev["payload"]["note"].is_string())
        .ok_or("missing status note event")?;
    assert!(
        note_ev["payload"]["note"]
            .as_str()
            .is_some_and(|s| s.contains("[REDACTED]") && !s.contains("tick123"))
    );

    // Terminal log/review channels redact stdout plus ANSI/OSC control sequences.
    for suffix in ["log", "review"] {
        let resp = daemon
            .req(
                "GET",
                &format!(
                    "/api/workspaces/{}/processes/{root_pid}/{suffix}",
                    daemon.ws_id
                ),
                None,
                &[],
            )
            .await?;
        assert_eq!(resp.status, 200, "{suffix}: {}", resp.text);
        let text = resp.json()?.to_string();
        for forbidden in [
            "rawsecret",
            "lbp_rawtoken",
            "window-title",
            "nestedleak",
            "leaky-unknown",
            "supersecret123",
            "lbp_live_secret",
        ] {
            assert!(
                !text.contains(forbidden),
                "{suffix} channel leaked {forbidden}: {text}"
            );
        }
        assert!(
            text.contains("[REDACTED]"),
            "{suffix} missing redaction marker"
        );
    }

    // Reap with a secret-bearing summary: exit_summary redacts and stderr summary emits on exit.
    let msg = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals/{goal_id}/message", daemon.ws_id),
            Some(json!({ "content": "REAP" })),
            &[],
        )
        .await?;
    assert_eq!(msg.status, 200, "{}", msg.text);
    let reaped = wait_until(|| async {
        let procs = daemon
            .req(
                "GET",
                &format!("/api/workspaces/{}/goals/{goal_id}/processes", daemon.ws_id),
                None,
                &[],
            )
            .await?
            .json()?;
        Ok(procs
            .as_array()
            .and_then(|list| list.iter().find(|p| p["process_id"] == root_pid).cloned())
            .filter(|proc| proc["state"] == "REAPED"))
    })
    .await?;
    let summary = reaped["exit_summary"]
        .as_str()
        .ok_or("missing exit_summary")?;
    assert!(!summary.contains("exitsecret"), "{summary}");
    assert!(summary.contains("[REDACTED]"), "{summary}");
    let stderr_events = wait_until(|| async {
        let resp = daemon.req("GET", &transcript_url, None, &[]).await?;
        if resp.status != 200 {
            return Ok(None);
        }
        let list = resp.json()?;
        let arr = match list.as_array() {
            Some(arr) => arr,
            None => return Ok(None),
        };
        Ok(arr
            .iter()
            .find(|ev| ev["kind"] == "status" && ev["payload"]["event"] == "process_stderr")
            .cloned())
    })
    .await?;
    assert_eq!(stderr_events["payload"]["category"], "auth");
    assert_eq!(stderr_events["payload"]["truncated"], false);
    assert!(
        stderr_events["payload"]["summary"]
            .as_str()
            .is_some_and(|s| s.contains("[REDACTED]") && s.contains("unauthorized"))
    );
    daemon.stop().await?;
    Ok(())
}

struct DefaultDaemon {
    child: Child,
    origin: String,
    token: String,
}

impl Drop for DefaultDaemon {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

async fn spawn_default_daemon(cwd: &Path, data: &Path) -> Result<DefaultDaemon, Box<dyn Error>> {
    let mut cmd = TokioCommand::new(env!("CARGO_BIN_EXE_lockbayd"));
    cmd.args([
        "--port",
        "0",
        "--data-dir",
        &data.to_string_lossy(),
        "--ephemeral-parent-pid",
        &std::process::id().to_string(),
        "--allow-dev-origin",
    ])
    .current_dir(cwd)
    .stdin(Stdio::null())
    .stderr(Stdio::piped())
    .stdout(Stdio::null());
    let mut child = cmd.spawn()?;
    let stderr = child.stderr.take().ok_or("missing lockbayd stderr")?;
    let mut reader = BufReader::new(stderr);
    let mut line = String::new();
    timeout(Duration::from_secs(30), reader.read_line(&mut line)).await??;
    let origin = line
        .trim()
        .strip_prefix("lockbayd listening on ")
        .ok_or_else(|| format!("unexpected startup line: {line}"))?
        .to_owned();
    let token = fs::read_to_string(data.join("daemon.token"))?
        .trim()
        .to_owned();
    Ok(DefaultDaemon {
        child,
        origin,
        token,
    })
}

async fn daemon_req(
    daemon: &DefaultDaemon,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<common::HttpRes, Box<dyn Error>> {
    let text = body.map(|v| v.to_string());
    let auth = format!("Bearer {}", daemon.token);
    raw_http(
        method,
        &format!("{}{path}", daemon.origin),
        text.as_deref(),
        &[("x-lockbay-client", "desktop-ui"), ("authorization", &auth)],
    )
    .await
}

#[tokio::test]
async fn packaged_default_startup_ignores_cwd_and_restores_saved_workspace() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    init_repo(&repo)?;
    let data = tmp.path().join("data");
    let cwd1 = tmp.path().join("readonly_install");
    fs::create_dir_all(&cwd1)?;
    // Blocking `.harness` entry: old startup touched cwd before listening and failed here.
    fs::write(cwd1.join(".harness"), "blocked")?;

    let first = spawn_default_daemon(&cwd1, &data).await?;
    let health = daemon_req(&first, "GET", "/api/health", None).await?;
    assert_eq!(health.status, 200, "{}", health.text);
    let body = health.json()?;
    assert_eq!(body["workspaces_count"], 0);
    assert!(body["active_workspace_id"].is_null());
    assert!(fs::read_to_string(cwd1.join(".harness"))?.contains("blocked"));
    assert!(!cwd1.join(".lockbay").exists(), "cwd must not be polluted");

    let opened = daemon_req(
        &first,
        "POST",
        "/api/workspaces",
        Some(json!({ "repo_root": repo.to_string_lossy() })),
    )
    .await?;
    assert!(
        opened.status < 300,
        "open failed: {} {}",
        opened.status,
        opened.text
    );
    let ws_id = opened.json()?["active_workspace_id"]
        .as_str()
        .ok_or("missing active workspace")?
        .to_owned();
    drop(first);
    sleep(Duration::from_millis(200)).await;

    let cwd2 = tmp.path().join("another_readonly_install");
    fs::create_dir_all(&cwd2)?;
    fs::write(cwd2.join(".harness"), "blocked-again")?;
    let second = spawn_default_daemon(&cwd2, &data).await?;
    let health = daemon_req(&second, "GET", "/api/health", None).await?;
    assert_eq!(health.status, 200, "{}", health.text);
    let body = health.json()?;
    assert_eq!(body["workspaces_count"], 1, "{body}");
    assert_eq!(body["active_workspace_id"], ws_id);
    assert!(
        !cwd2.join(".lockbay").exists(),
        "recovery must not touch cwd"
    );
    drop(second);
    Ok(())
}

#[tokio::test]
async fn explicit_workspace_still_mounts_on_cli() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    init_repo(&repo)?;
    let daemon = Daemon::start(&repo, &data).await?;
    let health = daemon.req("GET", "/api/health", None, &[]).await?;
    assert_eq!(health.status, 200);
    assert_eq!(health.json()?["workspaces_count"], 1);
    daemon.stop().await?;
    Ok(())
}
