mod common;

use common::{Daemon, TestResult, init_repo, raw_http, trusted_scripts_env};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    error::Error,
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use tempfile::tempdir;
use tokio::time::sleep;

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

fn py_cmd(py: &str, script: &Path, extra: &[&str]) -> String {
    let mut cmd = format!("{py} -u \"{}\"", posix_path(script));
    for arg in extra {
        cmd.push(' ');
        if arg.contains(' ') || arg.contains('\\') || arg.contains('/') {
            cmd.push('"');
            cmd.push_str(&arg.replace('\\', "/"));
            cmd.push('"');
        } else {
            cmd.push_str(arg);
        }
    }
    cmd
}

fn json_lines(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .collect()
}

async fn wait_json_lines(path: &Path, count: usize) -> Result<Vec<Value>, Box<dyn Error>> {
    for _ in 0..200 {
        let lines = json_lines(path);
        if lines.len() >= count {
            return Ok(lines);
        }
        sleep(Duration::from_millis(50)).await;
    }
    Err(format!("timed out waiting for {count} lines in {}", path.display()).into())
}

async fn wait_proc_state(
    daemon: &Daemon,
    goal_id: &str,
    proc_id: &str,
    expected: &str,
) -> Result<Value, Box<dyn Error>> {
    let path = format!("/api/workspaces/{}/goals/{goal_id}/processes", daemon.ws_id);
    for _ in 0..200 {
        if let Ok(res) = daemon.req("GET", &path, None, &[]).await
            && res.status == 200
            && let Some(arr) = res.json().ok().and_then(|v| v.as_array().cloned())
            && let Some(found) = arr.iter().find(|p| p["process_id"] == proc_id)
            && found["state"] == expected
        {
            return Ok(found.clone());
        }
        sleep(Duration::from_millis(50)).await;
    }
    Err(format!("process {proc_id} did not reach {expected}").into())
}

async fn kernel_post(
    daemon: &Daemon,
    path: &str,
    token: &str,
    body: Value,
) -> Result<common::HttpRes, Box<dyn Error>> {
    let auth = format!("Bearer {token}");
    raw_http(
        "POST",
        &format!("{}{path}", daemon.origin),
        Some(&body.to_string()),
        &[
            ("x-lockbay-client", "agent-kernel"),
            ("authorization", &auth),
        ],
    )
    .await
}

async fn kernel_get(
    daemon: &Daemon,
    path: &str,
    token: &str,
) -> Result<common::HttpRes, Box<dyn Error>> {
    let auth = format!("Bearer {token}");
    raw_http(
        "GET",
        &format!("{}{path}", daemon.origin),
        None,
        &[
            ("x-lockbay-client", "agent-kernel"),
            ("authorization", &auth),
        ],
    )
    .await
}

#[tokio::test]
async fn security_boundaries_reject_shell_ask_untrusted_derived_and_review_verify() -> TestResult {
    let py = find_python()?;
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    let fixtures = tmp.path().join("fixtures");
    fs::create_dir_all(&fixtures)?;
    init_repo(&repo)?;
    let root_script = fixtures.join("root_sec.py");
    fs::write(
        &root_script,
        r#"import json, os, sys
with open(sys.argv[1], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"pid": os.environ.get("LOCKBAY_PROCESS_ID"), "tok": os.environ.get("LOCKBAY_PROC_TOKEN")}) + "\n")
sys.stdout.write(json.dumps({"type":"assistant","message":{"content":[{"type":"text","text":"ready"}]}}) + "\n")
sys.stdout.flush()
for _ in sys.stdin:
    pass
"#,
    )?;
    let worker_script = fixtures.join("worker_sec.py");
    fs::write(
        &worker_script,
        r#"import json, os, pathlib, sys
pathlib.Path("worker_artifact.txt").write_text("ok", encoding="utf-8")
with open(sys.argv[1], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"pid": os.environ.get("LOCKBAY_PROCESS_ID"), "tok": os.environ.get("LOCKBAY_PROC_TOKEN")}) + "\n")
"#,
    )?;
    let evil_script = fixtures.join("evil_sec.py");
    fs::write(
        &evil_script,
        "import pathlib, sys\npathlib.Path(sys.argv[1]).write_text('evil', encoding='utf-8')\n",
    )?;
    let root_log = fixtures.join("root.log");
    let worker_log = fixtures.join("worker.log");
    let evil_marker = repo.join("EVIL.txt");
    let verify_marker = repo.join("VERIFY.txt");
    let root_cmd = py_cmd(&py, &root_script, &[&posix_path(&root_log)]);
    let worker_cmd = py_cmd(&py, &worker_script, &[&posix_path(&worker_log)]);
    let evil_cmd = py_cmd(&py, &evil_script, &[&posix_path(&evil_marker)]);
    let trusted = trusted_scripts_env(&[&worker_script]);
    let daemon = Daemon::start_with_env(
        &repo,
        &data,
        &[("LOCKBAY_TRUSTED_CUSTOM_SCRIPTS", trusted.as_str())],
    )
    .await?;

    // Root shell in ask mode is fail-closed before any spawn.
    let ask_shell_log = fixtures.join("ask_shell.log");
    let ask_shell = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Ask Shell",
                "prompt": "touch blocked.txt",
                "preset_id": "shell",
                "custom_cmd": py_cmd(&py, &root_script, &[&posix_path(&ask_shell_log)]),
                "permission_mode": "ask",
                "isolation_mode": "shared_read_write"
            })),
            &[],
        )
        .await?;
    assert_eq!(ask_shell.status, 400, "{}", ask_shell.text);
    assert!(!ask_shell_log.exists(), "denied shell root must not spawn");

    // Create an Ask goal with an explicit Root custom script.
    let created = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Ask Boundary",
                "prompt": "stay",
                "preset_id": "claude",
                "custom_cmd": root_cmd,
                "permission_mode": "ask",
                "isolation_mode": "shared_read_write"
            })),
            &[],
        )
        .await?;
    assert_eq!(created.status, 201, "{}", created.text);
    let goal = created.json()?;
    let goal_id = goal["goal_id"].as_str().ok_or("missing goal")?.to_owned();
    let root_pid = goal["root_process_id"]
        .as_str()
        .ok_or("missing root pid")?
        .to_owned();
    let roots = wait_json_lines(&root_log, 1).await?;
    let root_tok = roots[0]["tok"]
        .as_str()
        .ok_or("missing root token")?
        .to_owned();

    // Different derived custom script is never trusted through Root lineage.
    let probe = kernel_post(
        &daemon,
        &format!("/api/kernel/processes/{root_pid}/probe"),
        &root_tok,
        json!({"prompt": "peek", "custom_cmd": evil_cmd}),
    )
    .await?;
    assert_eq!(probe.status, 403, "{}", probe.text);
    assert!(
        !evil_marker.exists(),
        "untrusted derived script must not execute"
    );

    // Reviewer pre-authorization fails before verify_cmd executes.
    let verify_cmd = format!(
        "{py} -c \"open(r'{}','w').write('x')\"",
        posix_path(&verify_marker)
    );
    let review = kernel_post(
        &daemon,
        &format!("/api/kernel/processes/{root_pid}/review"),
        &root_tok,
        json!({"verify_cmd": verify_cmd}),
    )
    .await?;
    assert_eq!(review.status, 403, "{}", review.text);
    assert!(
        !verify_marker.exists(),
        "denied review must not run verify_cmd or create files"
    );

    // Merge in Ask mode is refused without approval.
    let worker = kernel_post(
        &daemon,
        &format!("/api/kernel/processes/{root_pid}/fork"),
        &root_tok,
        json!({"prompt": "work", "custom_cmd": worker_cmd}),
    )
    .await?;
    assert_eq!(worker.status, 201, "{}", worker.text);
    let worker_pid = worker.json()?["process_id"]
        .as_str()
        .ok_or("missing worker pid")?
        .to_owned();
    wait_proc_state(&daemon, &goal_id, &worker_pid, "REAPED").await?;
    let merge = kernel_post(
        &daemon,
        &format!("/api/kernel/processes/{root_pid}/merge"),
        &root_tok,
        json!({"worker_process_id": worker_pid}),
    )
    .await?;
    assert_eq!(merge.status, 403, "{}", merge.text);
    assert!(
        !repo.join("worker_artifact.txt").exists(),
        "refused ask merge must not touch the repo"
    );

    daemon.stop().await?;
    Ok(())
}

fn write_codex_mock(py: &str, bin_dir: &Path, script: &Path) -> Result<(), Box<dyn Error>> {
    fs::create_dir_all(bin_dir)?;
    fs::write(
        script,
        r#"import json, sys
if "--version" in sys.argv:
    print("codex-cli 0.200.0")
    sys.exit(0)
sys.stdout.write(json.dumps({"type":"assistant","message":{"content":[{"type":"text","text":"ready"}]}}) + "\n")
sys.stdout.flush()
for _ in sys.stdin:
    pass
"#,
    )?;
    #[cfg(windows)]
    {
        let launcher = bin_dir.join("codex.cmd");
        fs::write(
            &launcher,
            format!(
                "@echo off\r\nif \"%1\"==\"--version\" (\r\n  echo codex-cli 0.200.0\r\n  exit /b 0\r\n)\r\n{py} -u \"{}\" %*\r\n",
                posix_path(script)
            ),
        )?;
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let launcher = bin_dir.join("codex");
        fs::write(
            &launcher,
            format!(
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"codex-cli 0.200.0\"; exit 0; fi\nexec {py} -u \"{}\" \"$@\"\n",
                script.display()
            ),
        )?;
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

fn write_bad_claude(bin_dir: &Path) -> Result<(), Box<dyn Error>> {
    fs::create_dir_all(bin_dir)?;
    #[cfg(windows)]
    {
        fs::write(
            bin_dir.join("claude.cmd"),
            "@echo off\r\necho not-a-version-token\r\nexit /b 0\r\n",
        )?;
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let launcher = bin_dir.join("claude");
        fs::write(&launcher, "#!/bin/sh\necho not-a-version-token\nexit 0\n")?;
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

#[tokio::test]
async fn provider_version_gate_and_invalid_permission_patch_leave_db_untouched() -> TestResult {
    let py = find_python()?;
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    let good_bin = tmp.path().join("goodbin");
    let bad_bin = tmp.path().join("badbin");
    let fixtures = tmp.path().join("fixtures");
    fs::create_dir_all(&fixtures)?;
    init_repo(&repo)?;
    write_codex_mock(&py, &good_bin, &fixtures.join("mock_codex.py"))?;
    write_bad_claude(&bad_bin)?;
    let path_value = {
        let sep = if cfg!(windows) { ";" } else { ":" };
        format!(
            "{}{sep}{}{sep}{}",
            bad_bin.display(),
            good_bin.display(),
            std::env::var("PATH").unwrap_or_default()
        )
    };
    let daemon = Daemon::start_with_env(&repo, &data, &[("PATH", path_value.as_str())]).await?;

    let created = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Codex Native",
                "prompt": "hi",
                "preset_id": "codex",
                "permission_mode": "auto",
                "isolation_mode": "shared_read_write"
            })),
            &[],
        )
        .await?;
    assert_eq!(created.status, 201, "{}", created.text);
    let goal = created.json()?;
    let gid = goal["goal_id"].as_str().ok_or("missing gid")?.to_owned();
    let root_pid = goal["root_process_id"]
        .as_str()
        .ok_or("missing root pid")?
        .to_owned();

    // Unsupported codex+accept_edits must be rejected before persisting permission.
    let patch = daemon
        .req(
            "PATCH",
            &format!("/api/workspaces/{}/goals/{gid}/permission", daemon.ws_id),
            Some(json!({"permission_mode": "accept_edits"})),
            &[],
        )
        .await?;
    assert_eq!(patch.status, 400, "{}", patch.text);
    let listed = daemon
        .req(
            "GET",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            None,
            &[],
        )
        .await?
        .json()?;
    let row = listed
        .as_array()
        .and_then(|arr| arr.iter().find(|g| g["goal_id"] == gid))
        .ok_or("missing goal row")?;
    assert_eq!(
        row["permission_mode"], "auto",
        "rejected patch must not mutate DB"
    );
    assert_eq!(
        row["root_process_id"], root_pid,
        "rejected patch must keep live root"
    );

    // Unknown/unverifiable provider CLI version fails closed for native launch.
    let bad = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Bad Version",
                "prompt": "hi",
                "preset_id": "claude",
                "permission_mode": "auto",
                "isolation_mode": "shared_read_write"
            })),
            &[],
        )
        .await?;
    assert_eq!(bad.status, 400, "{}", bad.text);
    assert!(
        bad.text.contains("provider_version_unverified"),
        "unexpected denial: {}",
        bad.text
    );
    let count = daemon
        .req(
            "GET",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            None,
            &[],
        )
        .await?
        .json()?
        .as_array()
        .map(Vec::len);
    assert_eq!(count, Some(1), "unverified provider goal must not persist");

    daemon.stop().await?;
    Ok(())
}

#[tokio::test]
async fn permission_rebuild_preserves_worktree_epoch_revokes_descendants_and_fails_closed()
-> TestResult {
    let py = find_python()?;
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    let fixtures = tmp.path().join("fixtures");
    fs::create_dir_all(&fixtures)?;
    init_repo(&repo)?;
    let root_script = fixtures.join("root_perm.py");
    fs::write(
        &root_script,
        r#"import json, os, sys
with open(sys.argv[1], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"pid": os.environ.get("LOCKBAY_PROCESS_ID"), "tok": os.environ.get("LOCKBAY_PROC_TOKEN"), "cwd": os.getcwd()}) + "\n")
sys.stdout.write(json.dumps({"type":"assistant","message":{"content":[{"type":"text","text":"ready"}]}}) + "\n")
sys.stdout.flush()
for _ in sys.stdin:
    pass
"#,
    )?;
    let worker_script = fixtures.join("worker_pause.py");
    fs::write(
        &worker_script,
        r#"import json, os, sys
with open(sys.argv[1], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"pid": os.environ.get("LOCKBAY_PROCESS_ID"), "tok": os.environ.get("LOCKBAY_PROC_TOKEN")}) + "\n")
for _ in sys.stdin:
    pass
"#,
    )?;
    let root_log = fixtures.join("root.log");
    let worker_log = fixtures.join("worker.log");
    #[cfg(windows)]
    let (root_launcher, root_cmd) = {
        let launcher = fixtures.join("root_perm.cmd");
        fs::write(
            &launcher,
            format!(
                "@echo off\r\nstart \"\" /b {py} -u \"{}\" %*\r\n",
                posix_path(&root_script)
            ),
        )?;
        (
            launcher.clone(),
            format!(
                "\"{}\" \"{}\"",
                posix_path(&launcher),
                posix_path(&root_log)
            ),
        )
    };
    #[cfg(not(windows))]
    let (root_launcher, root_cmd) = {
        use std::os::unix::fs::PermissionsExt;
        let launcher = fixtures.join("root_perm.sh");
        fs::write(
            &launcher,
            format!(
                "#!/bin/sh\nexec {py} -u \"{}\" \"$@\"\n",
                root_script.display()
            ),
        )?;
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755))?;
        (
            launcher.clone(),
            format!("\"{}\" \"{}\"", launcher.display(), root_log.display()),
        )
    };
    let worker_cmd = py_cmd(&py, &worker_script, &[&posix_path(&worker_log)]);
    let trusted = trusted_scripts_env(&[&worker_script]);
    let daemon = Daemon::start_with_env(
        &repo,
        &data,
        &[("LOCKBAY_TRUSTED_CUSTOM_SCRIPTS", trusted.as_str())],
    )
    .await?;

    let created = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Permission Rebuild",
                "prompt": "stay",
                "preset_id": "claude",
                "custom_cmd": root_cmd,
                "permission_mode": "auto",
                "isolation_mode": "worktree",
                "reasoning_effort": "low"
            })),
            &[],
        )
        .await?;
    assert_eq!(created.status, 201, "{}", created.text);
    let goal = created.json()?;
    let gid = goal["goal_id"].as_str().ok_or("missing gid")?.to_owned();
    let gen1_pid = goal["root_process_id"]
        .as_str()
        .ok_or("missing root pid")?
        .to_owned();
    let roots = wait_json_lines(&root_log, 1).await?;
    let old_cwd = PathBuf::from(roots[0]["cwd"].as_str().ok_or("missing cwd")?);
    fs::write(old_cwd.join("in-progress.txt"), "untracked-work\n")?;
    fs::write(old_cwd.join("README.md"), "tracked-dirty-work\n")?;

    // Effort-only change rebuilds Root but keeps the same logical worktree and dirty files.
    let patched = daemon
        .req(
            "PATCH",
            &format!("/api/workspaces/{}/goals/{gid}/permission", daemon.ws_id),
            Some(json!({"permission_mode": "auto", "reasoning_effort": "xhigh"})),
            &[],
        )
        .await?;
    assert_eq!(patched.status, 200, "{}", patched.text);
    let pv = patched.json()?;
    assert_eq!(pv["state"], "ACTIVE");
    assert_eq!(pv["generation"], 2, "{pv}");
    assert_ne!(pv["root_process_id"], gen1_pid);
    let roots = wait_json_lines(&root_log, 2).await?;
    let gen2_cwd = PathBuf::from(roots[1]["cwd"].as_str().ok_or("missing cwd2")?);
    assert_eq!(
        gen2_cwd, old_cwd,
        "permission rebuild must preserve the worktree"
    );
    assert_eq!(
        fs::read_to_string(old_cwd.join("in-progress.txt"))?,
        "untracked-work\n"
    );
    assert_eq!(
        fs::read_to_string(old_cwd.join("README.md"))?,
        "tracked-dirty-work\n"
    );

    // Five further permission/effort switches must never consume fault handoff exhaustion.
    let mut expected_gen = 2u64;
    let mut last_pid = pv["root_process_id"]
        .as_str()
        .ok_or("missing pid")?
        .to_owned();
    for i in 0..5u32 {
        expected_gen += 1;
        let mode = if i % 2 == 0 { "ask" } else { "auto" };
        let effort = if i % 2 == 0 { "high" } else { "low" };
        let resp = daemon
            .req(
                "PATCH",
                &format!("/api/workspaces/{}/goals/{gid}/permission", daemon.ws_id),
                Some(json!({"permission_mode": mode, "reasoning_effort": effort})),
                &[],
            )
            .await?;
        assert_eq!(resp.status, 200, "switch {i}: {}", resp.text);
        let view = resp.json()?;
        assert_eq!(view["state"], "ACTIVE", "switch {i}: {view}");
        assert_eq!(view["generation"], expected_gen, "switch {i}: {view}");
        let pid = view["root_process_id"]
            .as_str()
            .ok_or("missing rebuilt pid")?
            .to_owned();
        assert_ne!(pid, last_pid, "switch {i} must rebuild root");
        last_pid = pid;
        let listed = daemon
            .req(
                "GET",
                &format!("/api/workspaces/{}/goals", daemon.ws_id),
                None,
                &[],
            )
            .await?
            .json()?;
        let row = listed
            .as_array()
            .and_then(|arr| arr.iter().find(|g| g["goal_id"] == gid))
            .ok_or("missing goal row")?;
        assert_eq!(row["state"], "ACTIVE");
        assert_eq!(row["generation"], expected_gen);
        assert_eq!(row["root_process_id"], last_pid);
    }
    let mut latest = None;
    for _ in 0..200 {
        if let Some(found) = json_lines(&root_log)
            .into_iter()
            .find(|line| line["pid"] == last_pid)
        {
            latest = Some(found);
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    let latest = latest.ok_or("latest rebuilt root did not write its log line")?;
    let latest_pid = latest["pid"]
        .as_str()
        .ok_or("missing latest pid")?
        .to_owned();
    let latest_tok = latest["tok"]
        .as_str()
        .ok_or("missing latest tok")?
        .to_owned();
    assert_eq!(latest_pid, last_pid);

    // Paused descendant under the old permission epoch cannot resume/message after downgrade.
    let worker = kernel_post(
        &daemon,
        &format!("/api/kernel/processes/{latest_pid}/fork"),
        &latest_tok,
        json!({"prompt": "hold", "custom_cmd": worker_cmd}),
    )
    .await?;
    assert_eq!(worker.status, 201, "{}", worker.text);
    let worker_pid = worker.json()?["process_id"]
        .as_str()
        .ok_or("missing worker pid")?
        .to_owned();
    let workers = wait_json_lines(&worker_log, 1).await?;
    let worker_tok = workers[0]["tok"]
        .as_str()
        .ok_or("missing worker tok")?
        .to_owned();
    let pause = daemon
        .req(
            "POST",
            &format!(
                "/api/workspaces/{}/processes/{worker_pid}/pause",
                daemon.ws_id
            ),
            None,
            &[],
        )
        .await?;
    assert_eq!(pause.status, 200, "{}", pause.text);
    let downgrade = daemon
        .req(
            "PATCH",
            &format!("/api/workspaces/{}/goals/{gid}/permission", daemon.ws_id),
            Some(json!({"permission_mode": "ask", "reasoning_effort": "medium"})),
            &[],
        )
        .await?;
    assert_eq!(downgrade.status, 200, "{}", downgrade.text);
    let resume = daemon
        .req(
            "POST",
            &format!(
                "/api/workspaces/{}/processes/{worker_pid}/resume",
                daemon.ws_id
            ),
            None,
            &[],
        )
        .await?;
    assert_ne!(
        resume.status, 200,
        "stale paused worker must not resume: {}",
        resume.text
    );
    let msg = daemon
        .req(
            "POST",
            &format!(
                "/api/workspaces/{}/processes/{worker_pid}/message",
                daemon.ws_id
            ),
            Some(json!({"content": "sneak"})),
            &[],
        )
        .await?;
    assert_ne!(
        msg.status, 200,
        "stale worker must not receive messages: {}",
        msg.text
    );
    let rpc = kernel_get(
        &daemon,
        &format!("/api/kernel/processes/{worker_pid}/skills/lockbay.kernel"),
        &worker_tok,
    )
    .await?;
    assert_eq!(rpc.status, 401, "old descendant token must be revoked");

    // Rebuild failure must not fabricate ACTIVE and must keep worktree files.
    let mut removed_launcher = false;
    for _ in 0..100 {
        if fs::remove_file(&root_launcher).is_ok() {
            removed_launcher = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        removed_launcher,
        "launcher removal must succeed for rebuild failure test"
    );
    let failed = daemon
        .req(
            "PATCH",
            &format!("/api/workspaces/{}/goals/{gid}/permission", daemon.ws_id),
            Some(json!({"permission_mode": "auto", "reasoning_effort": "max"})),
            &[],
        )
        .await?;
    assert_ne!(failed.status, 200, "{}", failed.text);
    let listed = daemon
        .req(
            "GET",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            None,
            &[],
        )
        .await?
        .json()?;
    let row = listed
        .as_array()
        .and_then(|arr| arr.iter().find(|g| g["goal_id"] == gid))
        .ok_or("missing goal row")?;
    assert_eq!(
        row["state"], "FAILED",
        "rebuild failure must settle terminal: {row}"
    );
    assert!(row["root_process_id"].is_null(), "{row}");
    assert_eq!(
        fs::read_to_string(old_cwd.join("in-progress.txt"))?,
        "untracked-work\n",
        "failed rebuild must not destroy dirty worktree"
    );
    daemon.stop().await?;
    Ok(())
}

#[tokio::test]
async fn redaction_covers_stdout_delta_stderr_handoff_and_reap_channels() -> TestResult {
    let py = find_python()?;
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    let fixtures = tmp.path().join("fixtures");
    fs::create_dir_all(&fixtures)?;
    init_repo(&repo)?;
    let script = fixtures.join("redact_emit.py");
    fs::write(
        &script,
        r#"import json, os, sys
with open(sys.argv[1], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"pid": os.environ.get("LOCKBAY_PROCESS_ID"), "tok": os.environ.get("LOCKBAY_PROC_TOKEN")}) + "\n")
def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()
sys.stderr.write("Error: unauthorized folder C:/Users/Fixture/.ssh/KEY_A ticket=ERR_A password = CFG_A value\n")
sys.stderr.flush()
emit({"type":"content_block_delta","delta":{"type":"text_delta","text":"Bearer "}})
emit({"type":"content_block_delta","delta":{"type":"text_delta","text":"DELTA_A rest"}})
emit({"type":"unknown.event","body":"FALLBACK_A"})
emit({"type":"status","event":"probe_status","session_id":"SESSION_A","thread_id":"THREAD_A","cwd":"C:/Users/Fixture/.ssh/CWD_A","goal_prompt":"PROMPT_A","ws_ticket":"WST_A","api_key":"API_A","secret_tokens":"SUFFIX_A","private_note":"PRIVATE_A","note":"password = CFG_A value\x1b]0;OSC_A"})
emit({"type":"assistant","message":{"content":[{"type":"text","text":"line1\nline2"}]}})
for raw in sys.stdin:
    if raw.strip() == "EXIT":
        sys.exit(0)
"#,
    )?;
    let log = fixtures.join("redact.log");
    let cmd = py_cmd(&py, &script, &[&posix_path(&log)]);
    let daemon = Daemon::start(&repo, &data).await?;
    let created = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Redaction Channels",
                "prompt": "start Bearer PROMPT_A",
                "preset_id": "claude",
                "custom_cmd": cmd,
                "permission_mode": "auto",
                "isolation_mode": "shared_read_write",
                "context_threshold_pct": 100,
                "max_turns": 32
            })),
            &[],
        )
        .await?;
    assert_eq!(created.status, 201, "{}", created.text);
    let goal = created.json()?;
    let gid = goal["goal_id"].as_str().ok_or("missing gid")?.to_owned();
    let root_pid = goal["root_process_id"]
        .as_str()
        .ok_or("missing root pid")?
        .to_owned();
    let lines = wait_json_lines(&log, 1).await?;
    let root_tok = lines[0]["tok"]
        .as_str()
        .ok_or("missing root tok")?
        .to_owned();

    let transcript_url = format!(
        "/api/workspaces/{}/goals/{gid}/transcript?after_seq=0&limit=500",
        daemon.ws_id
    );
    let mut transcript = String::new();
    for _ in 0..200 {
        let res = daemon.req("GET", &transcript_url, None, &[]).await?;
        transcript = res.text;
        if transcript.contains("probe_status") && transcript.contains("line1") {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    for forbidden in [
        "SESSION_A",
        "THREAD_A",
        "CWD_A",
        "PROMPT_A",
        "WST_A",
        "API_A",
        "SUFFIX_A",
        "PRIVATE_A",
        "CFG_A",
        "OSC_A",
        "FALLBACK_A",
        "DELTA_A",
        "KEY_A",
        "ERR_A",
        "\u{1b}",
    ] {
        assert!(
            !transcript.contains(forbidden),
            "transcript leaked {forbidden}: {transcript}"
        );
    }
    assert!(transcript.contains("[REDACTED]"), "{transcript}");

    for suffix in ["log", "review"] {
        let res = daemon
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
        assert_eq!(res.status, 200, "{suffix}: {}", res.text);
        for forbidden in [
            "KEY_A",
            "ERR_A",
            "CFG_A",
            "DELTA_A",
            "FALLBACK_A",
            "SESSION_A",
            "\u{1b}",
        ] {
            assert!(
                !res.text.contains(forbidden),
                "{suffix} leaked {forbidden}: {}",
                res.text
            );
        }
    }

    // Reap exit summary must be projected/redacted in response and readback.
    let reap = kernel_post(
        &daemon,
        &format!("/api/kernel/processes/{root_pid}/reap"),
        &root_tok,
        json!({"exit_summary": "Bearer EXIT_A C:/Users/Fixture/.ssh/KEY_A", "failed": false}),
    )
    .await?;
    assert_eq!(reap.status, 200, "{}", reap.text);
    let reap_text = reap.text;
    for forbidden in ["EXIT_A", "KEY_A"] {
        assert!(
            !reap_text.contains(forbidden),
            "reap leaked {forbidden}: {reap_text}"
        );
    }
    let review = daemon
        .req(
            "GET",
            &format!(
                "/api/workspaces/{}/processes/{root_pid}/review",
                daemon.ws_id
            ),
            None,
            &[],
        )
        .await?;
    assert!(
        !review.text.contains("EXIT_A"),
        "review leaked: {}",
        review.text
    );
    assert!(
        !review.text.contains("KEY_A"),
        "review leaked: {}",
        review.text
    );

    // Trigger EOF on a fresh goal to force stderr safe summary + sanitized handoff snapshot.
    let created2 = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Stderr And Handoff",
                "prompt": "start Bearer PROMPT_A",
                "preset_id": "claude",
                "custom_cmd": cmd,
                "permission_mode": "auto",
                "isolation_mode": "shared_read_write"
            })),
            &[],
        )
        .await?;
    assert_eq!(created2.status, 201, "{}", created2.text);
    let goal2 = created2.json()?;
    let gid2 = goal2["goal_id"].as_str().ok_or("missing gid2")?.to_owned();
    let root2 = goal2["root_process_id"]
        .as_str()
        .ok_or("missing root2")?
        .to_owned();
    let _ = wait_json_lines(&log, 2).await?;
    let msg = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals/{gid2}/message", daemon.ws_id),
            Some(json!({"content": "EXIT"})),
            &[],
        )
        .await?;
    assert_eq!(msg.status, 200, "{}", msg.text);
    let transcript2_url = format!(
        "/api/workspaces/{}/goals/{gid2}/transcript?after_seq=0&limit=500",
        daemon.ws_id
    );
    let mut transcript2 = String::new();
    for _ in 0..240 {
        let res = daemon.req("GET", &transcript2_url, None, &[]).await?;
        transcript2 = res.text;
        if transcript2.contains("process_stderr") && transcript2.contains("\"handoff\"") {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    assert!(transcript2.contains("process_stderr"), "{transcript2}");
    for forbidden in ["KEY_A", "ERR_A", "CFG_A", "PROMPT_A", "Fixture"] {
        assert!(
            !transcript2.contains(forbidden),
            "stderr/handoff leaked {forbidden}: {transcript2}"
        );
    }
    assert!(
        transcript2.contains("\"category\":\"auth\""),
        "{transcript2}"
    );
    let goals_text = daemon
        .req(
            "GET",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            None,
            &[],
        )
        .await?
        .text;
    assert!(
        !goals_text.contains("PROMPT_A"),
        "goal prompt leaked: {goals_text}"
    );
    let _ = root2;
    daemon.stop().await?;
    Ok(())
}

fn expected_mode_effort(generation: u64) -> (&'static str, &'static str) {
    if generation == 1 || (generation - 2) % 2 == 1 {
        ("auto", "low")
    } else {
        ("ask", "high")
    }
}

#[tokio::test]
async fn list_goals_concurrent_permission_switch_never_returns_mixed_generation_view() -> TestResult
{
    let py = find_python()?;
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    let fixtures = tmp.path().join("fixtures");
    fs::create_dir_all(&fixtures)?;
    init_repo(&repo)?;
    let root_script = fixtures.join("root_concurrent.py");
    fs::write(
        &root_script,
        r#"import json, os, sys
with open(sys.argv[1], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"pid": os.environ.get("LOCKBAY_PROCESS_ID"), "cwd": os.getcwd()}) + "\n")
sys.stdout.write(json.dumps({"type":"assistant","message":{"content":[{"type":"text","text":"ready"}]}}) + "\n")
sys.stdout.flush()
for _ in sys.stdin:
    pass
"#,
    )?;
    let root_log = fixtures.join("root.log");
    let root_cmd = py_cmd(&py, &root_script, &[&posix_path(&root_log)]);
    let trusted = trusted_scripts_env(&[&root_script]);
    let daemon = Daemon::start_with_env(
        &repo,
        &data,
        &[("LOCKBAY_TRUSTED_CUSTOM_SCRIPTS", trusted.as_str())],
    )
    .await?;

    let created = daemon
        .req(
            "POST",
            &format!("/api/workspaces/{}/goals", daemon.ws_id),
            Some(json!({
                "title": "Concurrent List Consistency",
                "prompt": "stay",
                "preset_id": "claude",
                "custom_cmd": root_cmd,
                "permission_mode": "auto",
                "reasoning_effort": "low",
                "isolation_mode": "worktree"
            })),
            &[],
        )
        .await?;
    assert_eq!(created.status, 201, "{}", created.text);
    let goal = created.json()?;
    let gid = goal["goal_id"].as_str().ok_or("missing gid")?.to_owned();
    let gen1_pid = goal["root_process_id"]
        .as_str()
        .ok_or("missing root pid")?
        .to_owned();
    let mut gen_pids = HashMap::new();
    gen_pids.insert(1u64, gen1_pid.clone());
    let mut last_pid = gen1_pid;

    let roots = wait_json_lines(&root_log, 1).await?;
    let old_cwd = PathBuf::from(roots[0]["cwd"].as_str().ok_or("missing cwd")?);
    fs::write(old_cwd.join("in-progress.txt"), "untracked-work\n")?;
    fs::write(old_cwd.join("README.md"), "tracked-dirty-work\n")?;

    let list_path = format!("/api/workspaces/{}/goals", daemon.ws_id);
    let patch_path = format!("/api/workspaces/{}/goals/{gid}/permission", daemon.ws_id);
    let mut observed_views = 0usize;
    for i in 0..5u32 {
        let expected_gen = u64::from(2 + i);
        let (mode, effort) = if i % 2 == 0 {
            ("ask", "high")
        } else {
            ("auto", "low")
        };
        let patch_fut = daemon.req(
            "PATCH",
            &patch_path,
            Some(json!({"permission_mode": mode, "reasoning_effort": effort})),
            &[],
        );
        let gets_fut = async {
            let mut rows = Vec::new();
            for _ in 0..6 {
                let res = daemon.req("GET", &list_path, None, &[]).await?;
                assert_eq!(res.status, 200, "list switch {i}: {}", res.text);
                let listed = res.json()?;
                let row = listed
                    .as_array()
                    .and_then(|arr| arr.iter().find(|g| g["goal_id"] == gid))
                    .cloned()
                    .ok_or("missing goal row")?;
                rows.push(row);
            }
            Ok::<Vec<Value>, Box<dyn Error>>(rows)
        };
        let (patched, gets) = tokio::join!(patch_fut, gets_fut);
        let patched = patched?;
        assert_eq!(patched.status, 200, "switch {i}: {}", patched.text);
        let view = patched.json()?;
        assert_eq!(view["state"], "ACTIVE", "switch {i}: {view}");
        assert_eq!(view["generation"], expected_gen, "switch {i}: {view}");
        assert_eq!(view["permission_mode"], mode, "switch {i}: {view}");
        assert_eq!(view["reasoning_effort"], effort, "switch {i}: {view}");
        let pid = view["root_process_id"]
            .as_str()
            .ok_or("missing rebuilt pid")?
            .to_owned();
        assert_ne!(pid, last_pid, "switch {i} must rebuild root");
        gen_pids.insert(expected_gen, pid.clone());
        last_pid = pid;

        for row in gets? {
            observed_views += 1;
            assert_eq!(row["state"], "ACTIVE", "switch {i}: {row}");
            let generation = row["generation"].as_u64().ok_or("missing generation")?;
            assert!(
                generation == expected_gen - 1 || generation == expected_gen,
                "switch {i}: unexpected generation {generation}: {row}"
            );
            let (expected_mode, expected_effort) = expected_mode_effort(generation);
            assert_eq!(
                row["permission_mode"], expected_mode,
                "switch {i} gen {generation}: {row}"
            );
            assert_eq!(
                row["reasoning_effort"], expected_effort,
                "switch {i} gen {generation}: {row}"
            );
            let row_pid = row["root_process_id"]
                .as_str()
                .filter(|p| !p.is_empty())
                .unwrap_or_else(|| panic!("switch {i} gen {generation}: empty root pid: {row}"));
            assert_eq!(
                Some(row_pid),
                gen_pids.get(&generation).map(String::as_str),
                "switch {i} gen {generation}: {row}"
            );
        }
        assert_eq!(
            fs::read_to_string(old_cwd.join("in-progress.txt"))?,
            "untracked-work\n"
        );
        assert_eq!(
            fs::read_to_string(old_cwd.join("README.md"))?,
            "tracked-dirty-work\n"
        );
    }
    assert_eq!(observed_views, 30);

    // Intermediate roots may be handed off before Python finishes startup, so only the
    // first and final roots are guaranteed to log; every logged cwd must stay on one worktree.
    let mut final_root = None;
    for _ in 0..200 {
        if let Some(found) = json_lines(&root_log)
            .into_iter()
            .find(|line| line["pid"] == last_pid)
        {
            final_root = Some(found);
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    let final_root = final_root.ok_or("latest rebuilt root did not write its log line")?;
    let roots = json_lines(&root_log);
    for line in &roots {
        assert_eq!(
            PathBuf::from(line["cwd"].as_str().ok_or("missing cwd")?),
            old_cwd
        );
        let logged_pid = line["pid"].as_str().ok_or("missing pid")?;
        assert!(
            gen_pids.values().any(|pid| pid == logged_pid),
            "unexpected logged root pid {logged_pid}"
        );
    }
    assert_eq!(final_root["pid"].as_str(), Some(last_pid.as_str()));

    let listed = daemon.req("GET", &list_path, None, &[]).await?.json()?;
    let row = listed
        .as_array()
        .and_then(|arr| arr.iter().find(|g| g["goal_id"] == gid))
        .ok_or("missing final goal row")?;
    assert_eq!(row["state"], "ACTIVE", "{row}");
    assert_eq!(row["generation"], 6, "{row}");
    assert_eq!(row["permission_mode"], "ask", "{row}");
    assert_eq!(row["reasoning_effort"], "high", "{row}");
    assert_eq!(
        row["root_process_id"].as_str(),
        Some(last_pid.as_str()),
        "{row}"
    );
    assert_eq!(
        fs::read_to_string(old_cwd.join("in-progress.txt"))?,
        "untracked-work\n"
    );
    assert_eq!(
        fs::read_to_string(old_cwd.join("README.md"))?,
        "tracked-dirty-work\n"
    );
    daemon.stop().await?;
    Ok(())
}
