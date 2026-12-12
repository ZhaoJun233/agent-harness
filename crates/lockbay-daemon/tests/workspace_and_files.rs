mod common;

use common::{Daemon, TestResult, init_repo, link_dir, recv_event, ws_connect};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;
use tempfile::tempdir;

fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[tokio::test]
async fn workspace_lifecycle_parent_pid_and_ws_events() -> TestResult {
    let tmp = tempdir()?;
    let first = tmp.path().join("first");
    let second = tmp.path().join("second");
    init_repo(&first)?;
    fs::create_dir_all(&second)?;
    let d = Daemon::start(&first, &tmp.path().join("data"), false).await?;

    // 非法 Client Header、Parent-Pid 校验与无效工作区 ID / Body 校验。
    assert_eq!(
        d.req(
            "GET",
            "/api/workspaces",
            None,
            &[("x-lockbay-client", "bad")]
        )
        .await?
        .status,
        403
    );
    for (pid, code) in [
        ("abc".to_owned(), 400),
        ("1".to_owned(), 409),
        (std::process::id().to_string(), 200),
    ] {
        let res = d
            .req(
                "GET",
                "/api/workspaces",
                None,
                &[("x-harness-parent-pid", &pid)],
            )
            .await?;
        assert_eq!(res.status, code, "pid={pid}");
    }
    assert_eq!(
        d.req(
            "POST",
            "/api/workspaces",
            Some(json!({"repo_root": first.join("missing")})),
            &[]
        )
        .await?
        .status,
        404
    );
    assert_eq!(
        d.req("POST", "/api/workspaces", Some(json!({})), &[])
            .await?
            .status,
        400
    );
    for bad in ["bad.", "CoN"] {
        assert_eq!(
            d.req("POST", &format!("/api/workspaces/{bad}/focus"), None, &[])
                .await?
                .status,
            400
        );
    }
    assert_eq!(
        d.req("POST", "/api/workspaces/ws-missing/focus", None, &[])
            .await?
            .status,
        404
    );

    // 打开/聚焦/关闭工作区并核对 WS workspaces_changed 与 4 个 agent_status 重置事件。
    let ticket = d.ws_ticket().await?;
    let mut ws = ws_connect(
        &d.ws_url(&format!("/ws/events?ticket={ticket}")),
        "http://localhost:5173",
    )
    .await?;
    let opened = d
        .req(
            "POST",
            "/api/workspaces",
            Some(json!({"repo_root": second})),
            &[],
        )
        .await?;
    assert_eq!(opened.status, 200);
    let ws_b = opened.json()?["active_workspace_id"]
        .as_str()
        .ok_or("missing ws_b")?
        .to_owned();
    let ev_open = recv_event(&mut ws, "workspaces_changed").await?;
    assert_eq!(ev_open["payload"]["active_workspace_id"], ws_b);

    assert_eq!(
        d.req(
            "POST",
            &format!("/api/workspaces/{}/focus", d.ws_id),
            None,
            &[]
        )
        .await?
        .status,
        200
    );
    let ev_focus = recv_event(&mut ws, "workspaces_changed").await?;
    assert_eq!(ev_focus["payload"]["active_workspace_id"], d.ws_id);

    for target in [&ws_b, &d.ws_id] {
        let closed = d
            .req("DELETE", &format!("/api/workspaces/{target}"), None, &[])
            .await?;
        assert_eq!(closed.status, 200);
        let _ = recv_event(&mut ws, "workspaces_changed").await?;
        for ordinal in 1..=4 {
            let reset = recv_event(&mut ws, "agent_status").await?;
            assert_eq!(reset["payload"]["agent_id"], format!("agent-{ordinal}"));
        }
    }
    let health = d.req("GET", "/api/health", None, &[]).await?.json()?;
    assert_eq!(health["workspaces_count"], 0);
    assert!(health["active_workspace"].is_null());
    d.stop().await
}

#[tokio::test]
async fn confined_files_redaction_and_optimistic_lock_race() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let outside = tmp.path().join("outside");
    init_repo(&repo)?;
    fs::create_dir_all(repo.join("src/.EnVdir"))?;
    fs::create_dir_all(repo.join("src/dir.PeM"))?;
    fs::create_dir_all(&outside)?;
    fs::write(repo.join("src/note.txt"), b"old\n")?;
    fs::write(repo.join("src/.EnVdir/settings"), b"private-secret")?;
    fs::write(repo.join("src/dir.PeM/n.txt"), b"private-secret")?;
    fs::write(repo.join("src/k.KEY"), b"private-secret")?;
    fs::write(repo.join("src/.envrc"), b"private-secret")?;
    fs::write(repo.join("src/bad.bin"), [0xff_u8, 0x00])?;
    fs::write(outside.join("keep"), b"sentinel")?;
    link_dir(&repo.join("inside"), &repo.join("src"))?;
    link_dir(&repo.join("src/outside"), &outside)?;

    let d = Daemon::start(&repo, &tmp.path().join("data"), false).await?;
    let base = format!("/api/workspaces/{}", d.ws_id);

    // 列表隐藏越界目录链接；敏感路径脱敏且不回传明文；符号链接标为只读。
    let listing = d
        .req("GET", &format!("{base}/files?path=src"), None, &[])
        .await?;
    assert_eq!(listing.status, 200);
    assert!(!listing.text.contains("\"outside\""));
    for rel in [
        "src/.EnVdir/settings",
        "src/dir.PeM/n.txt",
        "src/k.KEY",
        "src/.envrc",
    ] {
        let r = d
            .req("GET", &format!("{base}/file?path={rel}"), None, &[])
            .await?;
        assert_eq!(r.status, 200);
        assert!(
            !r.text.contains("private-secret"),
            "secret leaked for {rel}"
        );
    }
    let sym = d
        .req(
            "GET",
            &format!("{base}/file?path=inside/note.txt"),
            None,
            &[],
        )
        .await?;
    assert_eq!(sym.status, 200);
    assert_eq!(sym.json()?["readonly_reason"], "symlink");

    // 路径逃逸、NTFS ADS、保留名、.git/.lockbay 与越界链接均返回 403。
    for bad in [
        "../outside",
        "a:stream",
        "src/CoN.txt",
        ".GIT/config",
        ".LOCKBAY/a",
        "src/outside/keep",
    ] {
        let r = d
            .req("GET", &format!("{base}/file?path={bad}"), None, &[])
            .await?;
        assert_eq!(r.status, 403, "path={bad}");
    }
    assert_eq!(
        d.req(
            "PUT",
            &format!("{base}/file"),
            Some(json!({"path": "src/k.KEY", "content": "x", "force_overwrite": true})),
            &[]
        )
        .await?
        .status,
        403
    );

    // 乐观锁：缺 etag 或旧 etag 返回 409；正确 etag 原子写入并校验并发竞争 200/409。
    let orig_etag = sha256_hex(b"old\n");
    assert_eq!(
        d.req(
            "PUT",
            &format!("{base}/file"),
            Some(json!({"path": "src/note.txt", "content": "nope", "expected_etag": "obsolete"})),
            &[]
        )
        .await?
        .status,
        409
    );
    let content = "三\r\nsecond\n";
    let saved = d
        .req(
            "PUT",
            &format!("{base}/file"),
            Some(json!({"path": "src/note.txt", "content": content, "expected_etag": orig_etag})),
            &[],
        )
        .await?;
    assert_eq!(saved.status, 200);
    let next_etag = saved.json()?["etag"]
        .as_str()
        .ok_or("missing etag")?
        .to_owned();
    assert_eq!(next_etag, sha256_hex(content.as_bytes()));
    assert_eq!(fs::read(repo.join("src/note.txt"))?, content.as_bytes());
    assert_eq!(
        d.req(
            "PUT",
            &format!("{base}/file"),
            Some(json!({"path": "src/note.txt", "content": "bad\0", "force_overwrite": true})),
            &[]
        )
        .await?
        .status,
        400
    );

    let race_body = json!({"path": "src/note.txt", "content": "final", "expected_etag": next_etag});
    let file_url = format!("{base}/file");
    let (r1, r2) = tokio::join!(
        d.req("PUT", &file_url, Some(race_body.clone()), &[]),
        d.req("PUT", &file_url, Some(race_body), &[]),
    );
    let mut codes = [r1?.status, r2?.status];
    codes.sort_unstable();
    assert_eq!(codes, [200, 409]);
    assert_eq!(fs::read(outside.join("keep"))?, b"sentinel");
    d.stop().await
}
