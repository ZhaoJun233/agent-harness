#![allow(dead_code)]

use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request};
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::{client::legacy::Client, rt::TokioExecutor};
use serde_json::Value;
use std::{
    error::Error,
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpStream,
    process::{Child, Command},
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

pub(crate) type TestResult = Result<(), Box<dyn Error>>;
pub(crate) type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub(crate) struct HttpRes {
    pub(crate) status: u16,
    pub(crate) headers: HeaderMap,
    pub(crate) text: String,
}

impl HttpRes {
    pub(crate) fn json(&self) -> Result<Value, Box<dyn Error>> {
        Ok(serde_json::from_str(&self.text)?)
    }
}

pub(crate) struct Daemon {
    child: Child,
    pub(crate) origin: String,
    pub(crate) token: String,
    pub(crate) ws_id: String,
    pub(crate) data: PathBuf,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

impl Daemon {
    /// 启动隔离的真实 lockbayd 子进程（随机回环端口与临时数据目录）。
    pub(crate) async fn start(repo: &Path, data: &Path) -> Result<Self, Box<dyn Error>> {
        Self::start_with_env(repo, data, &[]).await
    }

    pub(crate) async fn start_with_env(
        repo: &Path,
        data: &Path,
        envs: &[(&str, &str)],
    ) -> Result<Self, Box<dyn Error>> {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_lockbayd"));
        cmd.args([
            "--port",
            "0",
            "--workspace",
            &repo.to_string_lossy(),
            "--data-dir",
            &data.to_string_lossy(),
            "--ephemeral-parent-pid",
            &std::process::id().to_string(),
            "--allow-dev-origin",
        ]);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        cmd.stderr(Stdio::piped()).stdout(Stdio::null());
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
        let health = raw_http("GET", &format!("{origin}/api/health"), None, &[]).await?;
        let ws_id = health.json()?["active_workspace_id"]
            .as_str()
            .ok_or("missing active_workspace_id")?
            .to_owned();
        Ok(Self {
            child,
            origin,
            token,
            ws_id,
            data: data.to_path_buf(),
        })
    }

    pub(crate) async fn req(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        extra: &[(&str, &str)],
    ) -> Result<HttpRes, Box<dyn Error>> {
        let url = if path.starts_with("http://") {
            path.to_owned()
        } else {
            format!("{}{path}", self.origin)
        };
        let auth_val = format!("Bearer {}", self.token);
        let mut hdrs: Vec<(&str, &str)> = Vec::new();
        let has_client = extra.iter().any(|(k, _)| {
            k.eq_ignore_ascii_case("x-lockbay-client") || k.eq_ignore_ascii_case("x-harness-client")
        });
        if !has_client {
            hdrs.push(("x-lockbay-client", "desktop-ui"));
        }
        if !extra
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("authorization"))
        {
            hdrs.push(("authorization", auth_val.as_str()));
        }
        hdrs.extend_from_slice(extra);
        let text = body.map(|v| v.to_string());
        raw_http(method, &url, text.as_deref(), &hdrs).await
    }

    pub(crate) async fn ws_ticket(&self) -> Result<String, Box<dyn Error>> {
        let res = self.req("POST", "/api/auth/ws-ticket", None, &[]).await?;
        if res.status != 200 {
            return Err(format!("ws-ticket failed: {} {}", res.status, res.text).into());
        }
        Ok(res.json()?["ticket"]
            .as_str()
            .ok_or("missing ws ticket")?
            .to_owned())
    }

    pub(crate) fn ws_url(&self, path: &str) -> String {
        format!("{}{path}", self.origin.replacen("http:", "ws:", 1))
    }

    pub(crate) async fn stop(mut self) -> Result<(), Box<dyn Error>> {
        let _ = self.child.kill().await;
        Ok(())
    }
}

/// Explicit trusted test-fixture contract: canonical script paths for derived custom scripts.
pub(crate) fn trusted_scripts_env(scripts: &[&Path]) -> String {
    let joined = std::env::join_paths(scripts.iter().map(|p| p.as_os_str().to_os_string()));
    joined
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub(crate) async fn raw_http(
    method: &str,
    url: &str,
    body: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<HttpRes, Box<dyn Error>> {
    let client = Client::builder(TokioExecutor::new()).build_http::<Full<Bytes>>();
    let mut builder = Request::builder()
        .method(method.parse::<Method>()?)
        .uri(url);
    if body.is_some()
        && !headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("content-type"))
    {
        builder = builder.header("content-type", "application/json");
    }
    for (k, v) in headers {
        builder = builder.header(
            HeaderName::from_bytes(k.as_bytes())?,
            HeaderValue::from_str(v)?,
        );
    }
    let payload = body
        .map(|s| Bytes::from(s.as_bytes().to_vec()))
        .unwrap_or_default();
    let req = builder.body(Full::new(payload))?;
    let resp = timeout(Duration::from_secs(20), client.request(req)).await??;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let raw = resp.into_body().collect().await?.to_bytes();
    let text = String::from_utf8_lossy(&raw).into_owned();
    Ok(HttpRes {
        status,
        headers,
        text,
    })
}

pub(crate) async fn ws_connect(
    url: &str,
    origin: &str,
) -> Result<WsStream, tokio_tungstenite::tungstenite::Error> {
    let mut req = url.into_client_request()?;
    if let Ok(val) = HeaderValue::from_str(origin) {
        req.headers_mut().insert("Origin", val);
    }
    let (stream, _) = connect_async(req).await?;
    Ok(stream)
}

pub(crate) async fn recv_event(ws: &mut WsStream, kind: &str) -> Result<Value, Box<dyn Error>> {
    timeout(Duration::from_secs(10), async {
        while let Some(item) = ws.next().await {
            if let Message::Text(text) = item? {
                let val: Value = serde_json::from_str(text.as_str())?;
                if val["type"].as_str() == Some(kind) {
                    return Ok(val);
                }
            }
        }
        Err(format!("stream closed before event `{kind}`").into())
    })
    .await?
}

pub(crate) fn git(root: &Path, args: &[&str]) -> Result<String, Box<dyn Error>> {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(root)
        .output()?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned().into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

pub(crate) fn init_repo(root: &Path) -> Result<String, Box<dyn Error>> {
    fs::create_dir_all(root)?;
    git(root, &["init", "-b", "main"])?;
    git(root, &["config", "core.autocrlf", "false"])?;
    git(root, &["config", "user.name", "Test"])?;
    git(root, &["config", "user.email", "t@local"])?;
    fs::write(root.join("README.md"), "hello\n")?;
    git(root, &["add", "README.md"])?;
    git(root, &["commit", "-m", "init"])?;
    git(root, &["rev-parse", "HEAD"])
}

pub(crate) fn link_dir(dst: &Path, src: &Path) -> io::Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    #[cfg(windows)]
    {
        junction::create(src, dst)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
}
