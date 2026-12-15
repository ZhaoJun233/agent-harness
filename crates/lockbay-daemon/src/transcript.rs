use crate::{
    api::{App, workspace_id},
    events::{self, Owner},
    goals::{parse_goal_id, workspace_root_and_terminals},
    security::ApiError,
};
use axum::{
    Json, Router,
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
    routing::get,
};
use lockbay_core::GoalId;
use lockbay_runtime::kernel::{AgentOsKernel, TranscriptEventView};
use serde::Deserialize;
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::broadcast;

#[derive(Deserialize)]
struct TranscriptQuery {
    after_seq: Option<i64>,
    limit: Option<u32>,
}

#[derive(Deserialize)]
struct TranscriptWsQuery {
    parent_pid: Option<String>,
    ticket: Option<String>,
    after_seq: Option<i64>,
}

pub(super) fn http_routes() -> Router<App> {
    Router::new().route(
        "/api/workspaces/{ws_id}/goals/{goal_id}/transcript",
        get(list_transcript),
    )
}

pub(super) fn ws_routes() -> Router<App> {
    Router::new().route("/ws/transcript/{ws_id}/{goal_id}", get(upgrade))
}

async fn list_transcript(
    State(app): State<App>,
    Path((raw_ws, raw_goal)): Path<(String, String)>,
    Query(q): Query<TranscriptQuery>,
) -> Result<Json<Vec<TranscriptEventView>>, ApiError> {
    let ws = workspace_id(raw_ws)?;
    let gid = parse_goal_id(raw_goal)?;
    let after_seq = q.after_seq.unwrap_or(0).max(0);
    let limit = q.limit.unwrap_or(200).clamp(1, 500);
    let (root, _) = workspace_root_and_terminals(&app, ws).await?;
    let kernel = app.kernel.clone();
    let events = tokio::task::spawn_blocking(move || {
        kernel.list_transcript_after(&root, &gid, after_seq, limit)
    })
    .await
    .map_err(|_| ApiError::internal())??;
    Ok(Json(events))
}

async fn upgrade(
    State(app): State<App>,
    Path((raw_ws, raw_goal)): Path<(String, String)>,
    Query(q): Query<TranscriptWsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let owner = Owner {
        parent_pid: q.parent_pid,
        ticket: q.ticket,
    };
    events::verify_ws(&headers, &owner, &app)?;
    let ws_id = workspace_id(raw_ws)?;
    let gid = parse_goal_id(raw_goal)?;
    let after_seq = q.after_seq.unwrap_or(0).max(0);
    let (root, _) = workspace_root_and_terminals(&app, ws_id).await?;
    // 先订阅实时广播再回放 SQLite 历史，确保 after_seq 之后不丢不重。
    let rx = app.kernel.subscribe_transcript(&gid);
    let done = app.stopping.subscribe();
    let kernel = app.kernel.clone();
    let backlog = read_all_after(kernel.clone(), root.clone(), gid.clone(), after_seq).await?;
    Ok(ws.on_upgrade(move |socket| {
        stream(
            socket,
            StreamCtx {
                kernel,
                root,
                goal_id: gid,
                after_seq,
                backlog,
            },
            rx,
            done,
        )
    }))
}

struct StreamCtx {
    kernel: Arc<AgentOsKernel>,
    root: PathBuf,
    goal_id: GoalId,
    after_seq: i64,
    backlog: Vec<TranscriptEventView>,
}

async fn read_all_after(
    kernel: Arc<AgentOsKernel>,
    root: PathBuf,
    goal_id: GoalId,
    after_seq: i64,
) -> Result<Vec<TranscriptEventView>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let mut cursor = after_seq;
        let mut out = Vec::new();
        loop {
            let batch = kernel.list_transcript_after(&root, &goal_id, cursor, 500)?;
            let count = batch.len();
            if let Some(last) = batch.last() {
                cursor = last.seq;
            }
            out.extend(batch);
            if count < 500 {
                break;
            }
        }
        Ok::<_, lockbay_runtime::ArtifactError>(out)
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(ApiError::from)
}

async fn send_event(socket: &mut WebSocket, ev: &TranscriptEventView) -> bool {
    let Ok(text) = serde_json::to_string(ev) else {
        return false;
    };
    matches!(
        tokio::time::timeout(
            Duration::from_secs(5),
            socket.send(Message::Text(text.into()))
        )
        .await,
        Ok(Ok(()))
    )
}

async fn catch_up(socket: &mut WebSocket, ctx: &StreamCtx, last_seq: &mut i64) -> bool {
    let Ok(missed) = read_all_after(
        ctx.kernel.clone(),
        ctx.root.clone(),
        ctx.goal_id.clone(),
        *last_seq,
    )
    .await
    else {
        return false;
    };
    for ev in &missed {
        if ev.seq > *last_seq {
            if !send_event(socket, ev).await {
                return false;
            }
            *last_seq = ev.seq;
        }
    }
    true
}

async fn stream(
    mut socket: WebSocket,
    ctx: StreamCtx,
    mut rx: broadcast::Receiver<TranscriptEventView>,
    mut done: tokio::sync::watch::Receiver<bool>,
) {
    let mut last_seq = ctx.after_seq;
    for ev in &ctx.backlog {
        if ev.seq > last_seq {
            if !send_event(&mut socket, ev).await {
                return;
            }
            last_seq = ev.seq;
        }
    }
    loop {
        tokio::select! {
            _ = async { let _ = done.wait_for(|v| *v).await; } => break,
            update = rx.recv() => match update {
                Ok(ev) if ev.seq == last_seq + 1 => {
                    if !send_event(&mut socket, &ev).await { break; }
                    last_seq = ev.seq;
                }
                Ok(ev) if ev.seq > last_seq + 1 => {
                    // 检测到序号跳跃（并发乱序广播），回表严格按 seq 顺序补齐，确保不重不漏。
                    if !catch_up(&mut socket, &ctx, &mut last_seq).await { break; }
                }
                Ok(_) => continue,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if !catch_up(&mut socket, &ctx, &mut last_seq).await { break; }
                }
                Err(_) => break,
            },
            msg = socket.recv() => match msg {
                Some(Ok(Message::Binary(_))) => {
                    let _ = socket.send(Message::Close(Some(CloseFrame { code: 1003, reason: "Text frames only".into() }))).await;
                    break;
                }
                None | Some(Err(_) | Ok(Message::Close(_))) => break,
                _ => (),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;
    use futures_util::StreamExt;
    use lockbay_runtime::{
        kernel::{AgentOsKernel, CreateGoalRequest},
        manual::Terminals,
    };
    use std::fs;
    use tokio_tungstenite::{connect_async, tungstenite::Message as ClientMsg};

    fn python_bin() -> Result<String, Box<dyn std::error::Error>> {
        for bin in ["python", "python3"] {
            if std::process::Command::new(bin)
                .arg("--version")
                .output()
                .is_ok_and(|o| o.status.success())
            {
                return Ok(bin.into());
            }
        }
        Err("python executable not found".into())
    }

    #[tokio::test]
    async fn ws_transcript_recovers_out_of_order_broadcast_without_dropping_frames()
    -> Result<(), Box<dyn std::error::Error>> {
        let python = python_bin()?;
        let tmp = tempfile::tempdir()?;
        let repo = tmp.path().join("repo");
        let data = tmp.path().join("data");
        fs::create_dir_all(&repo)?;
        fs::create_dir_all(&data)?;
        let script = tmp.path().join("emit2.py");
        fs::write(
            &script,
            "import json, sys\nfor i in (1, 2):\n    sys.stdout.write(json.dumps({'type':'assistant','message':{'content':[{'type':'text','text':f'msg-{i}'}]}})+'\\n')\n    sys.stdout.flush()\nfor _ in sys.stdin:\n    pass\n",
        )?;
        let kernel = Arc::new(AgentOsKernel::new(data, 0, None));
        let terminals = Terminals::default();
        let goal = kernel.create_goal(
            "ws-ooo",
            &repo,
            terminals,
            CreateGoalRequest {
                title: "OOO".into(),
                prompt: "go".into(),
                preset_id: "claude".into(),
                model_name: None,
                reasoning_effort: None,
                custom_cmd: Some(format!(
                    "{python} -u \"{}\"",
                    script.to_string_lossy().replace('\\', "/")
                )),
                permission_mode: "auto".into(),
                isolation_mode: "shared_read_write".into(),
                reference_dirs: Vec::new(),
                usage_limits: None,
                max_turns: Some(4),
                context_threshold_pct: Some(80),
                max_exec_ms: None,
            },
        )?;
        let gid: GoalId = goal.goal_id.parse()?;
        // 等待两条真实 Transcript 事件落盘（seq=1, seq=2）。
        let mut stored = Vec::new();
        for _ in 0..40 {
            stored = kernel.list_transcript_after(&repo, &gid, 0, 10)?;
            if stored.len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(stored.len() >= 2, "expected >= 2 stored transcript events");
        let (ev1, ev2) = (stored[0].clone(), stored[1].clone());
        assert_eq!((ev1.seq, ev2.seq), (1, 2));

        // 构造一个带人工乱序广播通道的真实 WS 端点：先推送 seq=2，再推送 seq=1，验证客户端收到 [1, 2] 且不丢不重。
        let (tx, _) = broadcast::channel::<TranscriptEventView>(16);
        let (stop_tx, _) = tokio::sync::watch::channel(false);
        let app = Router::new().route(
            "/ws",
            get({
                let (kernel, repo, gid, tx, stop_tx) = (
                    kernel.clone(),
                    repo.clone(),
                    gid.clone(),
                    tx.clone(),
                    stop_tx.clone(),
                );
                move |ws: WebSocketUpgrade| async move {
                    let rx = tx.subscribe();
                    let done = stop_tx.subscribe();
                    ws.on_upgrade(move |socket| {
                        stream(
                            socket,
                            StreamCtx {
                                kernel,
                                root: repo,
                                goal_id: gid,
                                after_seq: 0,
                                backlog: Vec::new(),
                            },
                            rx,
                            done,
                        )
                    })
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await?;
        // 故意乱序推送：先发 seq=2，再发 seq=1，再重复发 seq=2。
        let _ = tx.send(ev2.clone());
        let _ = tx.send(ev1.clone());
        let _ = tx.send(ev2);

        let mut received = Vec::new();
        for _ in 0..2 {
            let frame = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await?
                .ok_or("ws closed early")??;
            if let ClientMsg::Text(text) = frame {
                let parsed: TranscriptEventView = serde_json::from_str(text.as_str())?;
                received.push(parsed.seq);
            }
        }
        // 确认没有多余重复帧。
        let extra = tokio::time::timeout(Duration::from_millis(150), ws.next()).await;
        assert!(extra.is_err(), "unexpected duplicate frame: {extra:?}");
        assert_eq!(received, vec![1, 2]);

        stop_tx.send_replace(true);
        kernel.shutdown();
        server.abort();
        Ok(())
    }
}
