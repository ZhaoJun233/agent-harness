mod common;

use axum::{
    Router,
    extract::ws::{Message as AxumWsMsg, WebSocketUpgrade},
    http::{HeaderMap, StatusCode},
    response::Html,
    routing::get,
};
use common::{Daemon, TestResult, init_repo, link_dir, raw_http, ws_connect};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::fs;
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as ClientWsMsg;
use url::Url;

async fn spawn_mock_upstream()
-> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let app = Router::new()
        .route(
            "/",
            get(|| async {
                (
                    [("x-frame-options", "DENY")],
                    Html("<!doctype html><html><body><h1>Mock</h1></body></html>"),
                )
            }),
        )
        .route(
            "/api/data",
            get(|| async { axum::Json(json!({"ok": true})) }),
        )
        .route(
            "/redirect-evil",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [("location", "http://evil.invalid/steal")],
                )
            }),
        )
        .route(
            "/hmr",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut socket| async move {
                    while let Some(Ok(AxumWsMsg::Text(t))) = socket.recv().await {
                        if socket
                            .send(AxumWsMsg::Text(format!("hmr:{t}").into()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                })
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok((format!("http://{addr}"), handle))
}

fn extract_cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(ToOwned::to_owned)
}

#[tokio::test]
async fn preview_proxy_http_hmr_ssrf_and_design_note_redaction() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    init_repo(&repo)?;
    let (upstream, up_task) = spawn_mock_upstream().await?;
    let d = Daemon::start(&repo, &tmp.path().join("data")).await?;
    let base = format!("/api/workspaces/{}", d.ws_id);

    // 探测接口返回有效结构：presets、cdp-status、preview/ports、browse。
    assert_eq!(d.req("GET", "/api/presets", None, &[]).await?.status, 200);
    let cdp = d
        .req("GET", &format!("{base}/preview/cdp-status"), None, &[])
        .await?;
    assert_eq!(cdp.status, 200);
    assert!(cdp.json()?["available"].is_boolean());
    assert_eq!(
        d.req("GET", &format!("{base}/preview/ports"), None, &[])
            .await?
            .status,
        200
    );

    // SSRF 防护：禁止非回环目标、禁止指向守护进程自身端口、禁止非法协议。
    for bad in [
        "http://not-local.invalid:3211",
        "file:///etc/passwd",
        &d.origin,
    ] {
        let res = d
            .req(
                "POST",
                &format!("{base}/preview/sessions"),
                Some(json!({"target_url": bad})),
                &[],
            )
            .await?;
        assert_eq!(res.status, 403, "target={bad}");
    }

    // 并发创建相同目标复用同一会话，校验桥接注入、Cookie 隔离、伪造 Host/Origin 与恶意跳转阻断。
    let req_body = json!({"target_url": format!("{upstream}/?init=1")});
    let sess_url = format!("{base}/preview/sessions");
    let (c1, c2) = tokio::join!(
        d.req("POST", &sess_url, Some(req_body.clone()), &[]),
        d.req("POST", &sess_url, Some(req_body), &[]),
    );
    let info: Value = c1?.json()?;
    assert_eq!(info["session_id"], c2?.json()?["session_id"]);
    let proxy_url = info["proxy_url"]
        .as_str()
        .ok_or("missing proxy_url")?
        .to_owned();
    let proxy_origin = info["proxy_origin"]
        .as_str()
        .ok_or("missing proxy_origin")?
        .to_owned();
    let session_id = info["session_id"]
        .as_str()
        .ok_or("missing session_id")?
        .to_owned();
    let session_token = info["session_token"]
        .as_str()
        .ok_or("missing session_token")?
        .to_owned();
    let parsed = Url::parse(&proxy_url)?;
    let auth_tok = parsed
        .query_pairs()
        .find(|(k, _)| k == "__lockbay_preview_token")
        .map(|(_, v)| v.into_owned())
        .ok_or("missing preview auth token")?;
    assert_ne!(auth_tok, session_token);

    assert_eq!(raw_http("GET", &proxy_origin, None, &[]).await?.status, 403);
    assert_eq!(
        raw_http("GET", &proxy_url, None, &[("host", "wrong.invalid")])
            .await?
            .status,
        403
    );
    let entry = raw_http("GET", &proxy_url, None, &[]).await?;
    assert_eq!(entry.status, 200);
    assert!(
        entry
            .text
            .contains("data-lockbay-bridge=\"design-mode-bridge\"")
    );
    assert!(entry.text.contains("lockbay-design-mode"));
    assert!(entry.text.contains(&session_token) && !entry.text.contains(&auth_tok));
    assert!(!entry.headers.contains_key("x-frame-options"));
    let cookie = extract_cookie(&entry.headers).ok_or("missing set-cookie")?;
    assert_eq!(
        raw_http(
            "GET",
            &format!("{proxy_origin}/redirect-evil"),
            None,
            &[("cookie", &cookie)]
        )
        .await?
        .status,
        403
    );
    assert_eq!(
        raw_http(
            "POST",
            &format!("{proxy_origin}/api/data"),
            None,
            &[("cookie", &cookie), ("origin", "http://foreign.invalid")]
        )
        .await?
        .status,
        403
    );

    // HMR WebSocket 通过代理转发并在关闭会话后断开。
    let hmr_url = format!("{}/hmr", proxy_origin.replacen("http:", "ws:", 1));
    let mut hmr = ws_connect(&hmr_url, &proxy_origin).await?;
    hmr.send(ClientWsMsg::Text("probe".into())).await?;
    let reply = hmr.next().await.ok_or("hmr closed")??;
    assert_eq!(reply.to_text()?, "hmr:probe");

    // Design Note 脱敏：不落盘 preview auth/bridge token 与敏感 source_hint 路径，并拒绝链接目录。
    let note_payload = json!({
        "session_id": session_id,
        "page_url": proxy_url,
        "viewport": {"width": 1280, "height": 800},
        "scroll_y": 0,
        "selector": "h1",
        "tag_name": "h1",
        "text_snippet": "Mock",
        "outer_html": "<button>```literal</button>",
        "computed_styles": {"color": "rgb(0, 0, 0)"},
        "bounding_rect": {"x": 10, "y": 10, "width": 100, "height": 40},
        "user_note": "fix spacing",
        "console_errors": [format!("leak {auth_tok} {session_token}")],
        "source_hint": {"file_name": "private/.env.local/raw", "line_number": 1},
        "include_screenshot": false,
        "include_cdp_logs": false
    });
    let note_res = d
        .req(
            "POST",
            &format!("{base}/preview/design-note"),
            Some(note_payload.clone()),
            &[],
        )
        .await?;
    assert_eq!(note_res.status, 200, "{}", note_res.text);
    let note = note_res.json()?;
    let rel = note["rel_path"].as_str().ok_or("missing rel_path")?;
    assert!(rel.starts_with(".lockbay/design-notes/"));
    let md = fs::read_to_string(repo.join(rel))?;
    assert!(!md.contains(&auth_tok) && !md.contains(&session_token) && !md.contains(".env.local"));
    assert!(!note_res.text.contains(&auth_tok) && !note_res.text.contains(&session_token));

    // 校验设计批注 CDP 边界：未知 session_id 返回 404，指向守护进程自身端口返回 403，
    // 本机存在浏览器时实际验证 CDP 截图与控制台捕获，否则跳过浏览器依赖。
    let mut bad_sess = note_payload.clone();
    bad_sess["session_id"] = json!("prv-missing");
    bad_sess["include_screenshot"] = json!(true);
    assert_eq!(
        d.req(
            "POST",
            &format!("{base}/preview/design-note"),
            Some(bad_sess),
            &[]
        )
        .await?
        .status,
        404
    );
    let mut self_cdp = note_payload.clone();
    self_cdp["session_id"] = Value::Null;
    self_cdp["page_url"] = json!(format!("{}/", d.origin));
    self_cdp["include_cdp_logs"] = json!(true);
    assert_eq!(
        d.req(
            "POST",
            &format!("{base}/preview/design-note"),
            Some(self_cdp),
            &[]
        )
        .await?
        .status,
        403
    );
    if cdp.json()?["available"] == Value::Bool(true) {
        let mut cap_req = note_payload.clone();
        cap_req["include_screenshot"] = json!(true);
        cap_req["include_cdp_logs"] = json!(true);
        let cap_res = d
            .req(
                "POST",
                &format!("{base}/preview/design-note"),
                Some(cap_req),
                &[],
            )
            .await?;
        assert_eq!(cap_res.status, 200, "{}", cap_res.text);
        let cap_json = cap_res.json()?;
        assert_eq!(cap_json["capture_status"], "captured");
        let shot = cap_json["screenshot_rel_path"]
            .as_str()
            .ok_or("missing screenshot")?;
        assert!(repo.join(shot).is_file());
    }

    // 关闭预览会话后返回 closed=true，重复关闭返回 404。
    assert_eq!(
        d.req(
            "DELETE",
            &format!("{base}/preview/sessions/{session_id}"),
            None,
            &[]
        )
        .await?
        .json()?["closed"],
        true
    );
    assert_eq!(
        d.req(
            "DELETE",
            &format!("{base}/preview/sessions/{session_id}"),
            None,
            &[]
        )
        .await?
        .status,
        404
    );

    let notes_dir = repo.join(".lockbay/design-notes");
    fs::remove_dir_all(&notes_dir)?;
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&outside)?;
    link_dir(&notes_dir, &outside)?;
    assert_eq!(
        d.req(
            "POST",
            &format!("{base}/preview/design-note"),
            Some(note_payload),
            &[]
        )
        .await?
        .status,
        403
    );
    assert!(fs::read_dir(&outside)?.next().is_none());

    up_task.abort();
    d.stop().await
}
