mod common;
use common::{Daemon, TestResult, init_repo, raw_http};
use serde_json::{Value, json};
use std::fs;
use tempfile::tempdir;

const MEM: &str = "/api/memory/records";
const DISCOVER: &str = "/api/agents/discover";

fn rejected(response: &common::HttpRes, status: u16) -> TestResult {
    assert_eq!(response.status, status);
    assert_eq!(response.headers["cache-control"], "no-store");
    let code = match status {
        400 | 413 => "VALIDATION_ERROR",
        401 => "UNAUTHORIZED",
        403 => "FORBIDDEN",
        404 => "NOT_FOUND",
        409 => "CONFLICT",
        _ => return Err("unexpected status".into()),
    };
    let error = response.json()?;
    assert_eq!(error["code"], code);
    assert!(error["message"].is_string());
    assert_eq!(error.as_object().ok_or("object")?.len(), 2);
    Ok(())
}

#[tokio::test]
async fn protected_discovery_and_disabled_memory() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    init_repo(&repo)?;
    let daemon = Daemon::start(&repo, &data).await?;
    for (method, route) in [
        ("GET", DISCOVER),
        ("GET", "/api/mcp/servers"),
        ("GET", "/api/schedules/jobs"),
        ("GET", MEM),
        ("POST", MEM),
        ("DELETE", "/api/memory/records/1"),
    ] {
        rejected(
            &raw_http(method, &format!("{}{route}", daemon.origin), None, &[]).await?,
            401,
        )?;
        for (key, value, expected) in [
            ("authorization", "Bearer expired", 401),
            ("host", "untrusted.test", 403),
            ("origin", "null", 403),
            ("origin", "https://untrusted.test", 403),
            ("x-lockbay-client", "cli-hook", 403),
            ("x-lockbay-parent-pid", "0", 400),
            ("x-lockbay-parent-pid", "2147483647", 409),
        ] {
            let response = daemon.req(method, route, None, &[(key, value)]).await?;
            rejected(&response, expected)?;
            assert!(!response.text.contains(&daemon.token));
        }
    }
    assert_eq!(
        daemon
            .req(
                "GET",
                DISCOVER,
                None,
                &[
                    ("origin", "tauri://localhost"),
                    ("origin", "tauri://localhost")
                ]
            )
            .await?
            .status,
        403
    );
    let found = daemon
        .req("GET", DISCOVER, None, &[("origin", "tauri://localhost")])
        .await?;
    assert_eq!(found.status, 200);
    assert_eq!(found.json()?["agents"].as_array().ok_or("agents")?.len(), 3);
    assert!(!found.text.contains("resolved_path"));
    assert_eq!(found.headers["cache-control"], "no-store");
    assert_eq!(
        daemon
            .req("GET", "/api/agents/discover?workspace_id=bad", None, &[])
            .await?
            .status,
        400
    );
    rejected(&daemon.req("GET", MEM, None, &[]).await?, 403)?;
    assert!(
        !daemon
            .req("GET", "/api/health", None, &[])
            .await?
            .headers
            .contains_key("cache-control")
    );
    assert!(!data.join("memory.db").exists());
    daemon.stop().await
}

#[tokio::test]
async fn records_are_manual_paginated_and_persistent() -> TestResult {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let data = tmp.path().join("data");
    init_repo(&repo)?;
    fs::create_dir(&data)?;
    fs::write(
        data.join("config.toml"),
        "version=1\nmemory_enabled=true\n[[mcp_servers]]\nid='notes'\ntransport='stdio'\n[[schedules]]\nid='daily'\ncron='0 0 * * *'\naction='discover'\nenabled=true",
    )?;
    let daemon = Daemon::start(&repo, &data).await?;
    assert_eq!(
        daemon
            .req("GET", "/api/mcp/servers", None, &[])
            .await?
            .json()?["servers"][0]["status"],
        "DECLARED"
    );
    let jobs = daemon
        .req("GET", "/api/schedules/jobs", None, &[])
        .await?
        .json()?;
    assert_eq!(jobs["jobs"][0]["mode"], "PREVIEW");
    assert!(jobs["jobs"][0]["next_at"].as_str() > jobs["as_of"].as_str());
    let cases: Value = serde_json::from_str(include_str!("../../../frontend/tests/personal.json"))?;
    for input in cases["invalid"].as_array().ok_or("invalid cases")? {
        let response = daemon.req("POST", MEM, Some(input.clone()), &[]).await?;
        rejected(&response, 400)?;
        assert!(!response.text.contains("sentinel"));
    }
    let auth = format!("Bearer {}", daemon.token);
    for (body, media) in [
        (r#"{"text":"a","text":"b"}"#, vec!["application/json"]),
        (r#"{"text":"note"}"#, vec!["application/cloudevents+json"]),
        (
            r#"{"text":"note"}"#,
            vec!["application/json; charset=utf-8"],
        ),
        (
            r#"{"text":"note"}"#,
            vec!["application/json", "application/json"],
        ),
    ] {
        let mut headers = vec![
            ("authorization", auth.as_str()),
            ("x-lockbay-client", "desktop-ui"),
        ];
        headers.extend(media.into_iter().map(|value| ("content-type", value)));
        let response = raw_http(
            "POST",
            &format!("{}{MEM}", daemon.origin),
            Some(body),
            &headers,
        )
        .await?;
        rejected(&response, 400)?;
    }
    assert_eq!(
        daemon.req("GET", MEM, None, &[]).await?.json()?["records"],
        json!([])
    );
    for input in cases["valid"].as_array().ok_or("valid cases")? {
        let response = daemon.req("POST", MEM, Some(input.clone()), &[]).await?;
        assert_eq!(response.status, 201, "{}", response.text);
        assert_eq!(response.headers["cache-control"], "no-store");
        if input["text"]
            .as_str()
            .is_some_and(|text| text.starts_with('\u{feff}'))
        {
            assert_eq!(response.json()?["text"], "note");
        }
        assert_eq!(response.json()?["provenance"]["source"], "manual");
    }
    for suffix in [
        "?after=01",
        "?limit=0",
        "?limit=51",
        "?limit=2&limit=3",
        "?after=9223372036854775808",
        "?workspace_id=foo",
    ] {
        assert_eq!(
            daemon
                .req("GET", &format!("{MEM}{suffix}"), None, &[])
                .await?
                .status,
            400
        );
    }
    rejected(
        &daemon
            .req("POST", MEM, Some(json!({"text":"z".repeat(16384)})), &[])
            .await?,
        413,
    )?;
    let page = daemon
        .req("GET", &format!("{MEM}?limit=1"), None, &[])
        .await?
        .json()?;
    assert_eq!(page["next_after"], "1");
    for status in [200, 404] {
        let result = daemon.req("DELETE", &format!("{MEM}/1"), None, &[]).await?;
        assert_eq!(result.headers["cache-control"], "no-store");
        if status == 404 {
            rejected(&result, status)?;
        } else {
            assert_eq!(result.status, status);
        }
    }
    let previous = daemon.token.clone();
    daemon.stop().await?;
    let daemon = Daemon::start(&repo, &data).await?;
    assert_eq!(
        daemon
            .req(
                "GET",
                MEM,
                None,
                &[("authorization", &format!("Bearer {previous}"))]
            )
            .await?
            .status,
        401
    );
    let page = daemon
        .req("GET", &format!("{MEM}?after=1"), None, &[])
        .await?
        .json()?;
    assert_eq!(page["records"][0]["text"], "local notes");
    assert_eq!(page["next_after"], Value::Null);
    daemon.stop().await
}
