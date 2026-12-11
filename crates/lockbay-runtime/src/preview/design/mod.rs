mod files;
mod redact;
mod render;
mod request;
mod scalars;
pub(super) mod wire;
use super::{
    PreviewPool,
    target::{Target, clean_query},
};
use crate::artifacts::{ArtifactError as E, Result};
use std::path::Path;
use tokio_util::{sync::CancellationToken, task::task_tracker::TaskTrackerToken};
use url::{Position, Url};
use uuid::Uuid;
pub use wire::{DesignNote, NoteRequest};

#[derive(Default)]
pub(super) struct Capture {
    pub status: &'static str,
    pub warning: Option<String>,
    pub png: Option<Vec<u8>>,
    pub console: Vec<String>,
    pub network: Vec<String>,
}
pub struct NoteJob {
    request: NoteRequest,
    target: Option<Target>,
    keys: Vec<String>,
    session: Option<(CancellationToken, TaskTrackerToken)>,
    workspace: TaskTrackerToken,
}
pub struct NoteResult {
    request: NoteRequest,
    capture: Capture,
    session: Option<(CancellationToken, TaskTrackerToken)>,
    _workspace: TaskTrackerToken,
}
impl PreviewPool {
    pub fn note_job(&self, ws: &str, request: NoteRequest) -> Result<NoteJob> {
        let sessions = self.sessions();
        let keys = sessions
            .iter()
            .flat_map(|s| [s.proxy.auth.clone(), s.info.session_token.clone()])
            .collect();
        let mut lifetime = None;
        let target = if request.include_screenshot || request.include_cdp_logs {
            let session = request
                .session_id
                .as_ref()
                .map(|id| {
                    sessions
                        .iter()
                        .find(|s| s.info.workspace_id == ws && s.info.session_id == *id)
                        .ok_or_else(|| E::Missing(format!("Preview session not found: {id}")))
                })
                .transpose()?;
            lifetime = session.map(|s| (s.proxy.stop.clone(), s.proxy.sockets.token()));
            let mut candidate = request.page_url.clone();
            if let Some(s) = session
                && let Ok(mut url) = Url::parse(&candidate)
            {
                let (_, q) = clean_query(url.query().unwrap_or(""));
                url.set_query((!q.is_empty()).then_some(q.as_str()));
                if url.origin().ascii_serialization() == s.info.proxy_origin {
                    candidate =
                        format!("{}{}", s.proxy.target.origin, &url[Position::BeforePath..]);
                }
            }
            let t = Target::parse(&candidate)?;
            if session.is_some_and(|s| s.proxy.target.origin != t.origin) {
                return Err(E::Forbidden(
                    "Capture target does not belong to preview session".into(),
                ));
            }
            if t.address.port() == self.api
                || self.capture_ports.debugger() == Some(t.address.port())
                || sessions.iter().any(|s| s.port == t.address.port())
            {
                return Err(E::Forbidden(format!(
                    "Target port {} is reserved and blocked",
                    t.address.port()
                )));
            }
            Some(t)
        } else {
            None
        };
        Ok(NoteJob {
            request,
            target,
            keys,
            session: lifetime,
            workspace: self
                .note_tasks
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(ws.to_owned())
                .or_default()
                .token(),
        })
    }
}
impl NoteJob {
    pub async fn run(mut self, pool: &PreviewPool) -> Result<NoteResult> {
        let mut capture = match self.target {
            Some(t) => {
                let future = super::cdp::capture(pool, t, &self.request);
                if let Some((stop, _guard)) = &self.session {
                    tokio::select! {
                        biased;
                        _ = stop.cancelled() => return Err(E::Conflict("Preview session is closing".into())),
                        capture = future => capture,
                    }
                } else {
                    future.await
                }
            }
            None => Capture {
                status: "skipped",
                ..Default::default()
            },
        };
        redact::fields(&mut self.request, &mut capture, &self.keys);
        Ok(NoteResult {
            request: self.request,
            capture,
            session: self.session,
            _workspace: self.workspace,
        })
    }
}
impl NoteResult {
    pub fn save(mut self, root: &Path) -> Result<DesignNote> {
        if self.session.as_ref().is_some_and(|(s, _)| s.is_cancelled()) {
            return Err(E::Conflict("Preview session is closing".into()));
        }
        crate::worktrees::exclude_runtime(root)?;
        let dir = files::folder(root, "design-notes")?;
        let id = |prefix| format!("{prefix}-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let png = if let Some(bytes) = self.capture.png.take() {
            let d = files::folder(root, "design-captures")?;
            let name = format!("{}.png", id("cap"));
            files::publish(&d, &name, &bytes)?;
            Some((d, name))
        } else {
            None
        };
        let shot = png
            .as_ref()
            .map(|(_, n)| format!(".harness/design-captures/{n}"));
        let (note, md) = render::render(root, &self.request, id("dn"), shot, self.capture);
        if let Err(e) = files::publish(&dir, &format!("{}.md", note.note_id), md.as_bytes()) {
            if let Some((d, name)) = png {
                let _ = d.remove_file(name);
            }
            return Err(e);
        }
        Ok(note)
    }
}
