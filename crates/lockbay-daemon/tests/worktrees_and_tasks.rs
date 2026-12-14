mod common;

use common::{Daemon, TestResult, git, init_repo, link_dir, recv_event, ws_connect};
use lockbay_runtime::worktrees::Worktree;
use serde_json::json;
use std::fs;
use tempfile::tempdir;

#[tokio::test]
async fn worktree_diff_merge_redaction_and_safe_teardown() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    init_repo(&repo)?;
    fs::create_dir_all(repo.join("node_modules/pkg"))?;
    fs::write(repo.join("node_modules/pkg/keep"), b"main modules")?;
    fs::write(repo.join(".env.local"), b"fixture env")?;

    let wt_id = "agent-1".parse()?;
    let wt_mgr = Worktree::locate(&repo, &wt_id)?;
    wt_mgr.create(None)?;
    let wt_path = repo.join(".lockbay/worktrees/agent-1");
    fs::write(wt_path.join("README.md"), b"edited\n")?;
    fs::write(wt_path.join("extra.txt"), b"new\n")?;
    fs::write(wt_path.join(".env.example"), b"SETTING=public-template\n")?;
    fs::write(
        wt_path.join(".env.production"),
        b"SETTING=private-fixture\n",
    )?;
    fs::write(wt_path.join("signing.KEY"), b"private-fixture\n")?;
    git(
        &wt_path,
        &[
            "add",
            "-f",
            ".env.example",
            ".env.production",
            "signing.KEY",
        ],
    )?;

    let d = Daemon::start(&repo, &tmp.path().join("data")).await?;
    let base = format!("/api/workspaces/{}", d.ws_id);

    let diff = d
        .req("GET", &format!("{base}/worktrees/agent-1/diff"), None, &[])
        .await?;
    let alias = d
        .req("GET", &format!("{base}/agents/agent-1/diff"), None, &[])
        .await?;
    assert_eq!(diff.status, 200);
    assert_eq!(alias.status, 404);
    let diff_text = diff.json()?["diff"].as_str().unwrap_or_default().to_owned();
    assert!(diff_text.contains("public-template"));
    assert!(!diff_text.contains("private-fixture") && !diff_text.contains("fixture env"));

    // 主仓有未提交改动时拒绝合并（409），恢复后合并成功且私密文件不落主仓。
    fs::write(repo.join("README.md"), b"dirty main\n")?;
    assert_eq!(
        d.req(
            "POST",
            &format!("{base}/worktrees/agent-1/merge"),
            None,
            &[]
        )
        .await?
        .status,
        409
    );
    git(&repo, &["restore", "README.md"])?;
    let merged = d
        .req(
            "POST",
            &format!("{base}/worktrees/agent-1/merge"),
            None,
            &[],
        )
        .await?;
    assert_eq!(merged.status, 200);
    assert_eq!(merged.json()?["merged"], true);
    let state = d.req("GET", "/api/workspaces", None, &[]).await?.json()?;
    let meta = &state["workspaces"][0];
    assert_eq!(meta["head_commit"], merged.json()?["merge_commit"]);
    assert_eq!(meta["branch"], merged.json()?["target_branch"]);
    assert_eq!(fs::read(repo.join("README.md"))?, b"edited\n");
    assert_eq!(fs::read(repo.join("extra.txt"))?, b"new\n");
    assert!(!repo.join(".env.production").exists());
    assert!(!repo.join("signing.KEY").exists());

    // 拆解删除隔离区后主仓 node_modules 与 .env.local 完好无损。
    assert_eq!(
        d.req("DELETE", &format!("{base}/worktrees/agent-1"), None, &[])
            .await?
            .status,
        200
    );
    assert!(!wt_path.exists());
    assert_eq!(
        fs::read(repo.join("node_modules/pkg/keep"))?,
        b"main modules"
    );
    assert_eq!(fs::read(repo.join(".env.local"))?, b"fixture env");

    // 含外部目录指针的隔离区拒绝强拆（409 CONFLICT）并保护外部目录。
    let locked_id = "locked-id".parse()?;
    Worktree::locate(&repo, &locked_id)?.create(None)?;
    let locked_path = repo.join(".lockbay/worktrees/locked-id");
    let outside = tmp.path().join("external");
    fs::create_dir_all(&outside)?;
    fs::write(outside.join("keep"), b"untouched")?;
    link_dir(&locked_path.join("foreign"), &outside)?;
    let refused = d
        .req("DELETE", &format!("{base}/worktrees/locked-id"), None, &[])
        .await?;
    assert_eq!(refused.status, 409);
    assert_eq!(refused.json()?["code"], "CONFLICT");
    assert_eq!(fs::read(outside.join("keep"))?, b"untouched");
    d.stop().await
}

#[tokio::test]
async fn task_validation_reports_missing_fields_and_allowed_note_paths() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    init_repo(&repo)?;
    let daemon = Daemon::start(&repo, &tmp.path().join("data")).await?;
    let url = format!("/api/workspaces/{}/tasks", daemon.ws_id);
    let cases = [
        (
            json!({}),
            "body.title: Field required; body.prompt: Field required",
        ),
        (json!({"title":"t"}), "body.prompt: Field required"),
        (json!({"prompt":"p"}), "body.title: Field required"),
        (
            json!({"title":"t", "prompt":"p", "design_assets":{"note":"../bad.md"}}),
            r"body.design_assets.note: String should match pattern '^\.(?:lockbay|harness)/design-notes/dn-[0-9a-f]{12}\.md$'",
        ),
    ];
    let mut actual = Vec::new();
    let mut expected = Vec::new();
    for (body, message) in cases {
        let reply = daemon.req("POST", &url, Some(body), &[]).await?;
        actual.push((reply.status, reply.json()?));
        expected.push((400, json!({"code":"VALIDATION_ERROR", "message":message})));
    }
    daemon.stop().await?;
    assert_eq!(actual, expected);
    Ok(())
}

#[tokio::test]
async fn task_crud_verify_policy_logs_and_delete_concurrency() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    init_repo(&repo)?;
    let d = Daemon::start(&repo, &tmp.path().join("data")).await?;
    let base = format!("/api/workspaces/{}", d.ws_id);
    let ticket = d.ws_ticket().await?;
    let mut ws = ws_connect(
        &d.ws_url(&format!("/ws/events?ticket={ticket}")),
        "http://localhost:5173",
    )
    .await?;

    // 灾难性 verify_cmd 被 403 阻断；正常任务创建广播 task_updated。
    assert_eq!(
        d.req(
            "POST",
            &format!("{base}/tasks"),
            Some(json!({"title": "Bad", "prompt": "p", "verify_cmd": "rm -rf /"})),
            &[]
        )
        .await?
        .status,
        403
    );
    let created = d
        .req(
            "POST",
            &format!("{base}/tasks"),
            Some(json!({"title": "T1", "prompt": "do work", "verify_cmd": "pytest -q"})),
            &[],
        )
        .await?;
    assert_eq!(created.status, 200);
    let tid = created.json()?["task_id"]
        .as_str()
        .ok_or("missing task_id")?
        .to_owned();
    let ev = recv_event(&mut ws, "task_updated").await?;
    assert_eq!(ev["payload"]["task_id"], tid);

    // 存在下游依赖的任务不可被删除（409），日志读取自动剥离 ANSI 并处理超长截断。
    let child = d
        .req(
            "POST",
            &format!("{base}/tasks"),
            Some(json!({"title": "Child", "prompt": "p", "depends_on": [tid]})),
            &[],
        )
        .await?;
    assert_eq!(child.status, 200);
    let cid = child.json()?["task_id"]
        .as_str()
        .ok_or("missing child")?
        .to_owned();
    let _ = recv_event(&mut ws, "task_updated").await?;
    assert_eq!(
        d.req("DELETE", &format!("{base}/tasks/{tid}"), None, &[])
            .await?
            .status,
        409
    );

    let log_dir = repo.join(".harness/logs");
    fs::create_dir_all(&log_dir)?;
    fs::write(
        log_dir.join(format!("{tid}.log")),
        b"\x1b[32mok\x1b[0m\r\nline2\n",
    )?;
    let log_res = d
        .req("GET", &format!("{base}/tasks/{tid}/log"), None, &[])
        .await?;
    assert_eq!(log_res.status, 200);
    assert_eq!(log_res.json()?["log"], "ok\nline2\n");
    assert_eq!(
        d.req("GET", &format!("{base}/tasks/missing/log"), None, &[])
            .await?
            .status,
        404
    );

    // 并发删除同一任务仅成功一次（200 与 404），并广播 task_deleted。
    let del_url = format!("{base}/tasks/{cid}");
    let (d1, d2) = tokio::join!(
        d.req("DELETE", &del_url, None, &[]),
        d.req("DELETE", &del_url, None, &[]),
    );
    let mut codes = [d1?.status, d2?.status];
    codes.sort_unstable();
    assert_eq!(codes, [200, 404]);
    let del_ev = recv_event(&mut ws, "task_deleted").await?;
    assert_eq!(del_ev["payload"]["task_id"], cid);

    assert_eq!(
        d.req("DELETE", &format!("{base}/tasks/{tid}"), None, &[])
            .await?
            .status,
        200
    );
    d.stop().await
}
