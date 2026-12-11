use super::{Capture, Target};
use axum::body::{Body, to_bytes};
use futures_util::{SinkExt, StreamExt};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::TokioExecutor,
};
use serde_json::{Value, json};
use std::{collections::HashMap, io};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use url::Url;
pub(super) type R<T> = io::Result<T>;
pub(super) fn err() -> io::Error {
    io::Error::other("CDP protocol failure")
}
pub(super) struct Cdp {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    ids: u64,
    target: Target,
    pub(super) loaded: bool,
    pub(super) capture: Capture,
    urls: HashMap<String, String>,
    children: HashMap<u64, (String, bool)>,
}
impl Cdp {
    pub(super) async fn connect(port: u16, target: Target) -> R<Self> {
        let client: Client<HttpConnector, Body> =
            Client::builder(TokioExecutor::new()).build_http();
        let uri = format!("http://127.0.0.1:{port}/json/list")
            .parse()
            .map_err(|_| err())?;
        let resp = client.get(uri).await.map_err(|_| err())?;
        let data = to_bytes(Body::new(resp.into_body()), 256 * 1024)
            .await
            .map_err(|_| err())?;
        let pages: Vec<Value> = serde_json::from_slice(&data).map_err(|_| err())?;
        let raw = pages
            .iter()
            .filter(|p| p["type"] == "page")
            .filter_map(|p| p["webSocketDebuggerUrl"].as_str())
            .find(|s| {
                Url::parse(s).is_ok_and(|u| {
                    u.scheme() == "ws"
                        && u.host_str() == Some("127.0.0.1")
                        && u.port() == Some(port)
                        && u.username().is_empty()
                        && u.password().is_none()
                        && u.path().starts_with("/devtools/page/")
                })
            })
            .ok_or_else(err)?;
        let (ws, _) = connect_async_with_config(
            raw,
            Some(WebSocketConfig::default().max_message_size(Some(16 * 1024 * 1024))),
            false,
        )
        .await
        .map_err(|_| err())?;
        Ok(Self {
            ws,
            ids: 0,
            target,
            loaded: false,
            capture: Capture {
                status: "captured",
                ..Default::default()
            },
            urls: Default::default(),
            children: Default::default(),
        })
    }
    async fn send(&mut self, method: &str, params: Value, sid: Option<&str>) -> R<u64> {
        self.ids += 1;
        let mut o = json!({"id":self.ids,"method":method,"params":params});
        if let Some(s) = sid {
            o["sessionId"] = json!(s);
        }
        self.ws
            .send(Message::Text(o.to_string().into()))
            .await
            .map_err(|_| err())?;
        Ok(self.ids)
    }
    pub(super) async fn call(&mut self, m: &str, params: Value) -> R<Value> {
        let id = self.send(m, params, None).await?;
        loop {
            let msg = self.next().await?;
            if msg["id"] == id {
                if msg.get("error").is_some() {
                    return Err(err());
                }
                return Ok(msg["result"].clone());
            }
        }
    }
    pub(super) async fn next(&mut self) -> R<Value> {
        let msg = loop {
            match self.ws.next().await.transpose().map_err(|_| err())? {
                Some(Message::Text(v)) => {
                    break serde_json::from_str::<Value>(&v).map_err(|_| err())?;
                }
                None | Some(Message::Close(_)) => return Err(err()),
                _ => (),
            }
        };
        let p = &msg["params"];
        let sid = msg["sessionId"].as_str();
        if let Some((child, resume)) = msg["id"].as_u64().and_then(|id| self.children.remove(&id)) {
            if msg.get("error").is_some() {
                return Err(err());
            }
            if resume {
                self.send("Runtime.runIfWaitingForDebugger", json!({}), Some(&child))
                    .await?;
            }
        }
        match msg["method"].as_str().unwrap_or("") {
            "Fetch.requestPaused" => {
                let s = p["request"]["url"].as_str().unwrap_or("");
                let id = &p["requestId"];
                if s == "about:blank"
                    || s.starts_with("data:")
                    || Target::parse(s).is_ok_and(|t| t.origin == self.target.origin)
                {
                    self.send("Fetch.continueRequest", json!({"requestId":id}), sid)
                        .await?;
                } else {
                    self.send(
                        "Fetch.failRequest",
                        json!({"requestId":id,"errorReason":"BlockedByClient"}),
                        sid,
                    )
                    .await?;
                }
            }
            "Target.attachedToTarget" => {
                let s = p["sessionId"].as_str().ok_or_else(err)?;
                let id = self
                    .send(
                        "Fetch.enable",
                        json!({"patterns":[{"urlPattern":"*"}]}),
                        Some(s),
                    )
                    .await?;
                self.children.insert(
                    id,
                    (s.into(), p["waitingForDebugger"].as_bool() == Some(true)),
                );
            }
            "Page.loadEventFired" if sid.is_none() => self.loaded = true,
            "Runtime.consoleAPICalled" if self.capture.console.len() < 20 => {
                let level = p["type"].as_str().unwrap_or("");
                if matches!(level, "warning" | "error") {
                    let text = p["args"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v["value"].as_str().or(v["description"].as_str()))
                        .collect::<Vec<_>>()
                        .join(" ");
                    self.capture
                        .console
                        .push(limit(format!("[{level}] {text}")));
                }
            }
            "Runtime.exceptionThrown" if self.capture.console.len() < 20 => {
                let d = &p["exceptionDetails"];
                let text = d["exception"]["description"]
                    .as_str()
                    .or(d["text"].as_str())
                    .unwrap_or("");
                self.capture
                    .console
                    .push(limit(format!("[exception] {text}")));
            }
            "Network.requestWillBeSent" if self.urls.len() < 500 => {
                if let (Some(id), Some(url)) =
                    (p["requestId"].as_str(), p["request"]["url"].as_str())
                {
                    self.urls.insert(id.into(), limit(url.to_string()));
                }
            }
            "Network.loadingFailed" if self.capture.network.len() < 20 => {
                let t = p["type"].as_str().unwrap_or("Other");
                let reason = p["errorText"].as_str().unwrap_or("net::ERR_FAILED");
                let url = self
                    .urls
                    .remove(p["requestId"].as_str().unwrap_or(""))
                    .map(|s| format!("{s}: "))
                    .unwrap_or_default();
                self.capture
                    .network
                    .push(limit(format!("[{t}] {url}{reason}")));
            }
            _ => (),
        }
        Ok(msg)
    }
}
fn limit(s: String) -> String {
    s.chars().take(512).collect()
}
