mod bridge;
mod cdp;
mod design;
pub use design::{DesignNote, NoteJob, NoteRequest, NoteResult};
mod forward;
mod headers;
mod listener;
mod reservation;
mod target;
mod websocket;

use crate::artifacts::{ArtifactError as E, Result};
use axum::body::Body;
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::TokioExecutor,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::{Ipv4Addr, TcpListener},
    sync::{Arc, Mutex, MutexGuard, atomic::AtomicBool},
};
use target::{Target, entry_url};
use tokio::task::JoinHandle;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

#[derive(Deserialize, JsonSchema)]
pub struct CreateSession {
    pub target_url: String,
}
#[derive(Clone, Serialize, JsonSchema)]
pub struct SessionInfo {
    pub session_id: String,
    pub workspace_id: String,
    pub target_url: String,
    pub proxy_origin: String,
    pub proxy_url: String,
    pub session_token: String,
    pub created_at: String,
}
#[derive(Serialize, JsonSchema)]
pub struct ClosedSession {
    pub session_id: String,
    pub closed: bool,
}

struct Proxy {
    target: Target,
    origin: String,
    cookie: String,
    auth: String,
    active: AtomicBool,
    bridge: bridge::Bridge,
    client: Client<HttpConnector, Body>,
    stop: CancellationToken,
    sockets: TaskTracker,
}
struct Session {
    info: SessionInfo,
    proxy: Arc<Proxy>,
    port: u16,
    listener: JoinHandle<()>,
}
impl Drop for Proxy {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

pub struct PreviewPool {
    api: u16,
    sessions: Mutex<Vec<Session>>,
    origins: Vec<String>,
    capture: tokio::sync::Semaphore,
    capture_ports: reservation::CapturePorts,
    note_tasks: Mutex<HashMap<String, TaskTracker>>,
}
pub struct Retired {
    sessions: Vec<Session>,
    notes: Vec<TaskTracker>,
}
impl Retired {
    pub async fn drain(self) {
        for s in self.sessions {
            let _ = s.listener.await;
            s.proxy.sockets.close();
            s.proxy.sockets.wait().await;
        }
        for tracker in self.notes {
            tracker.close();
            tracker.wait().await;
        }
    }
}
impl PreviewPool {
    pub fn new(api: u16, origins: &[&str]) -> Self {
        Self {
            api,
            sessions: Default::default(),
            origins: origins.iter().map(|s| s.to_string()).collect(),
            capture: tokio::sync::Semaphore::new(1),
            capture_ports: Default::default(),
            note_tasks: Default::default(),
        }
    }
    fn sessions(&self) -> MutexGuard<'_, Vec<Session>> {
        self.sessions.lock().unwrap_or_else(|p| p.into_inner())
    }
    pub fn ports(&self) -> Vec<u16> {
        std::iter::once(self.api)
            .chain(self.sessions().iter().map(|s| s.port))
            .chain(self.capture_ports.debugger())
            .collect()
    }
    pub fn list(&self, ws: &str) -> Vec<SessionInfo> {
        self.sessions()
            .iter()
            .filter(|s| s.info.workspace_id == ws && !s.listener.is_finished())
            .map(|s| s.info.clone())
            .collect()
    }
    pub fn open(&self, ws: &str, request: CreateSession) -> Result<SessionInfo> {
        let target = Target::parse(&request.target_url)?;
        let mut sessions = self.sessions();
        if target.address.port() == self.api
            || self.capture_ports.debugger() == Some(target.address.port())
            || sessions.iter().any(|s| s.port == target.address.port())
        {
            return Err(E::Forbidden(format!(
                "Target port {} is reserved and blocked",
                target.address.port()
            )));
        }
        if let Some(s) = sessions
            .iter_mut()
            .find(|s| s.info.workspace_id == ws && s.proxy.target.origin == target.origin)
        {
            s.info.proxy_url = entry_url(&s.proxy.origin, &target, &s.proxy.auth)?;
            s.info.target_url = target.normalized;
            return Ok(s.info.clone());
        }
        if sessions.len() >= 4 {
            return Err(E::Conflict("Maximum preview sessions (4) reached".into()));
        }
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = socket.local_addr()?.port();
        if target.address.port() == port
            || self.capture_ports.contains(port)
            || sessions
                .iter()
                .any(|s| s.proxy.target.address.port() == port)
        {
            return Err(E::Conflict(
                "Preview port conflicts with an upstream".into(),
            ));
        }
        socket.set_nonblocking(true)?;
        let socket = tokio::net::TcpListener::from_std(socket)?;
        let origin = format!("http://127.0.0.1:{port}");
        let secret = || format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let (auth, token) = (secret(), secret());
        let info = SessionInfo {
            session_id: format!("prv-{}", &Uuid::new_v4().simple().to_string()[..12]),
            workspace_id: ws.into(),
            target_url: target.normalized.clone(),
            proxy_origin: origin.clone(),
            proxy_url: entry_url(&origin, &target, &auth)?,
            session_token: token.clone(),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        let proxy = Arc::new(Proxy {
            target,
            origin,
            cookie: format!("__harness_preview_auth_{port}"),
            auth,
            active: AtomicBool::new(false),
            bridge: bridge::Bridge::new(&token, &self.origins)?,
            client: Client::builder(TokioExecutor::new()).build_http(),
            stop: CancellationToken::new(),
            sockets: TaskTracker::new(),
        });
        let listener = tokio::spawn(listener::serve(socket, proxy.clone()));
        sessions.push(Session {
            info: info.clone(),
            port,
            proxy,
            listener,
        });
        Ok(info)
    }
    pub fn close(&self, ws: &str, id: &str) -> Result<Retired> {
        let mut all = self.sessions();
        let index = all
            .iter()
            .position(|s| s.info.workspace_id == ws && s.info.session_id == id)
            .ok_or_else(|| E::Missing(format!("Preview session not found: {id}")))?;
        let session = all.remove(index);
        session.proxy.stop.cancel();
        Ok(Retired {
            sessions: vec![session],
            notes: Vec::new(),
        })
    }
    pub fn retire(&self, ws: Option<&str>) -> Retired {
        let mut sessions = self.sessions();
        Retired {
            sessions: sessions
                .extract_if(.., |s| ws.is_none_or(|w| w == s.info.workspace_id))
                .inspect(|s| s.proxy.stop.cancel())
                .collect(),
            notes: self
                .note_tasks
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .extract_if(|id, _| ws.is_none_or(|w| w == id))
                .map(|(_, tracker)| tracker)
                .collect(),
        }
    }
}
