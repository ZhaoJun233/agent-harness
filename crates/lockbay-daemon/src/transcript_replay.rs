use axum::extract::ws::{CloseFrame, Message, WebSocket};
use lockbay_core::GoalId;
use lockbay_runtime::kernel::{
    AgentOsKernel, TranscriptEventView, TranscriptPage, TranscriptPageQuery,
};
use serde::Deserialize;
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::broadcast;

pub(super) const DEFAULT_PAGE_LIMIT: u32 = 200;
pub(super) const MAX_PAGE_LIMIT: u32 = 500;
pub(super) const DEFAULT_PAGE_BYTES: usize = 1024 * 1024;
const REPLAY_BATCH_LIMIT: u32 = 500;

#[derive(Debug, Deserialize)]
pub(super) struct TranscriptQuery {
    after_seq: Option<i64>,
    before_seq: Option<i64>,
    tail: Option<bool>,
    limit: Option<u32>,
}

/// Map HTTP query parameters to one exclusive page selector. `tail=true`, `before_seq`
/// and `after_seq` reject each other combination with a validation message.
pub(super) fn parse_page_query(q: &TranscriptQuery) -> Result<TranscriptPageQuery, &'static str> {
    let limit = q
        .limit
        .unwrap_or(DEFAULT_PAGE_LIMIT)
        .clamp(1, MAX_PAGE_LIMIT);
    let page = if q.tail == Some(true) {
        if q.after_seq.is_some() || q.before_seq.is_some() {
            return Err("tail=true is mutually exclusive with after_seq and before_seq");
        }
        TranscriptPage::Tail
    } else if let Some(before) = q.before_seq {
        if q.after_seq.is_some() {
            return Err("before_seq and after_seq are mutually exclusive");
        }
        if before < 1 {
            return Err("before_seq must be >= 1");
        }
        TranscriptPage::Before(before)
    } else {
        TranscriptPage::After(q.after_seq.unwrap_or(0).max(0))
    };
    Ok(TranscriptPageQuery {
        page,
        limit,
        max_bytes: DEFAULT_PAGE_BYTES,
    })
}

pub(super) struct StreamCtx {
    pub kernel: Arc<AgentOsKernel>,
    pub root: PathBuf,
    pub goal_id: GoalId,
    pub after_seq: i64,
    pub high_water: i64,
}

async fn latest_seq(ctx: &StreamCtx) -> Option<i64> {
    let (kernel, root, goal_id) = (ctx.kernel.clone(), ctx.root.clone(), ctx.goal_id.clone());
    tokio::task::spawn_blocking(move || kernel.latest_transcript_seq(&root, &goal_id).ok())
        .await
        .ok()
        .flatten()
}

/// WS replay bypasses the HTTP response byte budget (`usize::MAX`) so oversized rows are
/// delivered intact rather than replaced by truncation placeholders.
async fn fetch_after(ctx: &StreamCtx, cursor: i64) -> Option<Vec<TranscriptEventView>> {
    let (kernel, root, goal_id) = (ctx.kernel.clone(), ctx.root.clone(), ctx.goal_id.clone());
    let query = TranscriptPageQuery {
        page: TranscriptPage::After(cursor),
        limit: REPLAY_BATCH_LIMIT,
        max_bytes: usize::MAX,
    };
    tokio::task::spawn_blocking(move || kernel.list_transcript_page(&root, &goal_id, &query))
        .await
        .ok()?
        .ok()
}

/// Replay persisted events in fixed batches up to a captured high-water mark, never past it.
/// Callers subscribe to the live broadcast before capturing the mark so later events stream in.
async fn replay_to(
    socket: &mut WebSocket,
    ctx: &StreamCtx,
    target: i64,
    last_seq: &mut i64,
) -> bool {
    while *last_seq < target {
        let Some(batch) = fetch_after(ctx, *last_seq).await else {
            return false;
        };
        if batch.is_empty() {
            return true;
        }
        let mut progressed = false;
        for ev in batch {
            if ev.seq > target {
                return true;
            }
            if ev.seq > *last_seq {
                if !send_event(socket, &ev).await {
                    return false;
                }
                *last_seq = ev.seq;
                progressed = true;
            }
        }
        if !progressed {
            return false;
        }
    }
    true
}

async fn catch_up(socket: &mut WebSocket, ctx: &StreamCtx, last_seq: &mut i64) -> bool {
    let Some(target) = latest_seq(ctx).await else {
        return false;
    };
    replay_to(socket, ctx, target, last_seq).await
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

pub(super) async fn stream(
    mut socket: WebSocket,
    ctx: StreamCtx,
    mut rx: broadcast::Receiver<TranscriptEventView>,
    mut done: tokio::sync::watch::Receiver<bool>,
) {
    let mut last_seq = ctx.after_seq;
    if !replay_to(&mut socket, &ctx, ctx.high_water, &mut last_seq).await {
        return;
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

    fn raw(
        after_seq: Option<i64>,
        before_seq: Option<i64>,
        tail: Option<bool>,
        limit: Option<u32>,
    ) -> TranscriptQuery {
        TranscriptQuery {
            after_seq,
            before_seq,
            tail,
            limit,
        }
    }

    fn parsed(q: &TranscriptQuery) -> Result<TranscriptPageQuery, &'static str> {
        parse_page_query(q)
    }

    #[test]
    fn legacy_after_seq_defaults_and_limit_clamp_are_preserved() {
        let q = parsed(&raw(None, None, None, None)).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(q.page, TranscriptPage::After(0));
        assert_eq!(q.limit, DEFAULT_PAGE_LIMIT);
        assert_eq!(q.max_bytes, DEFAULT_PAGE_BYTES);

        let q =
            parsed(&raw(Some(-5), None, Some(false), Some(9999))).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(q.page, TranscriptPage::After(0));
        assert_eq!(q.limit, MAX_PAGE_LIMIT);

        let q = parsed(&raw(Some(7), None, None, Some(0))).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(q.page, TranscriptPage::After(7));
        assert_eq!(q.limit, 1);
    }

    #[test]
    fn tail_and_before_selectors_parse_and_reject_conflicts() {
        let tail = parsed(&raw(None, None, Some(true), Some(10))).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(tail.page, TranscriptPage::Tail);
        assert_eq!(tail.limit, 10);

        let before = parsed(&raw(None, Some(42), None, Some(5))).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(before.page, TranscriptPage::Before(42));
        assert_eq!(before.limit, 5);

        for bad in [
            raw(Some(0), None, Some(true), None),
            raw(None, Some(5), Some(true), None),
            raw(Some(1), Some(2), None, None),
            raw(None, Some(0), None, None),
            raw(None, Some(-1), None, None),
        ] {
            assert!(parsed(&bad).is_err(), "{bad:?}");
        }
    }
}
