use crate::{
    Blackboard, BoardError, StoreError, TranscriptEvent,
    goals::{parse_col, require_goal},
};
use lockbay_core::GoalId;
use rusqlite::{Row, params};

/// Hard cap aligned with the HTTP listing contract.
pub const MAX_PAGE_LIMIT: u32 = 500;
/// Default HTTP response byte budget for a single transcript page, including `[]` and commas.
pub const DEFAULT_MAX_PAGE_BYTES: usize = 1024 * 1024;
/// Outer `[` and `]` around the JSON array response.
const ARRAY_FRAME_BYTES: usize = 2;
/// Fixed keys and punctuation of one serialized `TranscriptEventView` envelope.
const EVENT_ENVELOPE_BYTES: usize = 66;

/// Exclusive page selector: forward cursor, reverse cursor, or latest tail window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TranscriptPage {
    After(i64),
    Before(i64),
    Tail,
}

/// Bounded transcript page request. All selectors return events in ascending seq order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TranscriptPageQuery {
    pub page: TranscriptPage,
    pub limit: u32,
    pub max_bytes: usize,
}

fn map_event_row(row: &Row<'_>) -> rusqlite::Result<Result<TranscriptEvent, StoreError>> {
    let goal_id: String = row.get(0)?;
    let proc_id: String = row.get(2)?;
    let kind: String = row.get(3)?;
    let record = (|| -> Result<TranscriptEvent, StoreError> {
        Ok(TranscriptEvent {
            goal_id: parse_col(&goal_id, "goal_id")?,
            seq: row.get(1)?,
            process_id: parse_col(&proc_id, "process_id")?,
            kind: parse_col(&kind, "transcript_kind")?,
            payload_json: row.get(4)?,
            created_at: row.get(5)?,
        })
    })();
    Ok(record)
}

fn validate(query: &TranscriptPageQuery) -> Result<(), BoardError> {
    if query.limit == 0 {
        return Err(BoardError::Validation("limit must be >= 1".into()));
    }
    if query.max_bytes == 0 {
        return Err(BoardError::Validation("max_bytes must be >= 1".into()));
    }
    match query.page {
        TranscriptPage::After(seq) if seq < 0 => {
            Err(BoardError::Validation("after_seq must be >= 0".into()))
        }
        TranscriptPage::Before(seq) if seq < 1 => {
            Err(BoardError::Validation("before_seq must be >= 1".into()))
        }
        _ => Ok(()),
    }
}

fn json_string_len(value: &str) -> usize {
    serde_json::to_string(value)
        .map_or_else(|_| value.len().saturating_add(2), |encoded| encoded.len())
}

fn decimal_len(value: i64) -> usize {
    let mut remaining = value.unsigned_abs();
    let mut digits = 1_usize;
    while remaining >= 10 {
        remaining /= 10;
        digits += 1;
    }
    digits
}

/// Serialized `TranscriptEventView` envelope estimate including payload JSON bytes.
fn event_wire_bytes(event: &TranscriptEvent) -> usize {
    EVENT_ENVELOPE_BYTES
        .saturating_add(json_string_len(event.goal_id.as_str()))
        .saturating_add(decimal_len(event.seq))
        .saturating_add(json_string_len(event.process_id.as_str()))
        .saturating_add(json_string_len(event.kind.as_str()))
        .saturating_add(event.payload_json.len())
        .saturating_add(json_string_len(&event.created_at))
}

/// JSON-string payloads project to `{"text": ...}` for every kind after redaction.
fn truncated_event(event: &TranscriptEvent) -> TranscriptEvent {
    let marker = format!(
        "[truncated transcript event: original payload {} bytes exceeds page byte budget]",
        event.payload_json.len()
    );
    let payload_json = serde_json::to_string(&marker)
        .unwrap_or_else(|_| "\"[truncated transcript event]\"".to_owned());
    TranscriptEvent {
        payload_json,
        ..event.clone()
    }
}

impl Blackboard {
    /// Fetch one bounded page without materializing rows past the budget. Reverse selectors
    /// read `ORDER BY seq DESC` and are flipped to ascending order before returning. When the
    /// first candidate alone exceeds `max_bytes`, it is replaced by a compact truncation
    /// summary that keeps its seq/kind/process_id metadata and lets cursors advance past it.
    pub fn list_transcript_page(
        &self,
        goal_id: &GoalId,
        query: &TranscriptPageQuery,
    ) -> Result<Vec<TranscriptEvent>, BoardError> {
        validate(query)?;
        require_goal(&self.conn, goal_id)?;
        let capped = i64::from(query.limit.min(MAX_PAGE_LIMIT));
        let reverse = !matches!(query.page, TranscriptPage::After(_));
        let sql = match query.page {
            TranscriptPage::After(_) => {
                "SELECT goal_id,seq,process_id,kind,payload_json,created_at \
                 FROM process_transcript_events WHERE goal_id = ?1 AND seq > ?2 \
                 ORDER BY seq ASC LIMIT ?3;"
            }
            TranscriptPage::Before(_) => {
                "SELECT goal_id,seq,process_id,kind,payload_json,created_at \
                 FROM process_transcript_events WHERE goal_id = ?1 AND seq < ?2 \
                 ORDER BY seq DESC LIMIT ?3;"
            }
            TranscriptPage::Tail => {
                "SELECT goal_id,seq,process_id,kind,payload_json,created_at \
                 FROM process_transcript_events WHERE goal_id = ?1 \
                 ORDER BY seq DESC LIMIT ?2;"
            }
        };
        let mut stmt = self.conn.prepare(sql).map_err(StoreError::from)?;
        let mapped = match query.page {
            TranscriptPage::After(seq) | TranscriptPage::Before(seq) => {
                stmt.query_map(params![goal_id.as_str(), seq, capped], map_event_row)
            }
            TranscriptPage::Tail => {
                stmt.query_map(params![goal_id.as_str(), capped], map_event_row)
            }
        };
        let rows = mapped.map_err(StoreError::from)?;
        let mut page: Vec<TranscriptEvent> = Vec::new();
        let mut used = ARRAY_FRAME_BYTES;
        for row in rows {
            let record = row.map_err(StoreError::from)?;
            let event = record.map_err(BoardError::from)?;
            let separator = usize::from(!page.is_empty());
            let needed = used
                .saturating_add(separator)
                .saturating_add(event_wire_bytes(&event));
            if needed <= query.max_bytes {
                used = needed;
                page.push(event);
                continue;
            }
            if page.is_empty() {
                let fallback = truncated_event(&event);
                let needed = used.saturating_add(event_wire_bytes(&fallback));
                if needed <= query.max_bytes {
                    used = needed;
                    page.push(fallback);
                    continue;
                }
            }
            break;
        }
        if reverse {
            page.reverse();
        }
        Ok(page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{NewGoal, NewProcess, NewTranscriptEvent, usage::Limits};
    use lockbay_core::{
        CapMask, ContextMode, IsolationMode, PermissionMode, ProcessId, ProcessKind, TranscriptKind,
    };
    use std::error::Error;
    use tempfile::tempdir;

    type TestResult = Result<(), Box<dyn Error>>;

    fn setup() -> Result<(tempfile::TempDir, Blackboard, GoalId, ProcessId), Box<dyn Error>> {
        let dir = tempdir()?;
        let mut board = Blackboard::new(&dir.path().join("board.db"))?;
        let goal_id: GoalId = "goal-page1".parse()?;
        let process_id: ProcessId = "proc-page1".parse()?;
        board.create_goal(&NewGoal {
            goal_id: goal_id.clone(),
            workspace_id: "ws-1".into(),
            title: "Page".into(),
            prompt: "prompt".into(),
            permission_mode: PermissionMode::Auto,
            isolation_mode: IsolationMode::Worktree,
            model_name: None,
            reasoning_effort: None,
            reference_dirs: Vec::new(),
            usage_limits: Limits {
                tokens: None,
                cost: None,
            },
        })?;
        board.create_process(&NewProcess {
            process_id: process_id.clone(),
            goal_id: goal_id.clone(),
            parent_id: None,
            kind: ProcessKind::Root,
            isolation_mode: IsolationMode::Worktree,
            context_mode: ContextMode::Persistent,
            cap_mask: CapMask::for_kind(ProcessKind::Root),
            depth: 0,
            generation: 1,
            preset_id: "claude".into(),
            model_name: None,
            reasoning_effort: None,
            worktree_path: None,
        })?;
        Ok((dir, board, goal_id, process_id))
    }

    fn append(
        board: &mut Blackboard,
        goal_id: &GoalId,
        process_id: &ProcessId,
        payload_bytes: usize,
    ) -> TestResult {
        let payload = format!("{{\"text\":\"{}\"}}", "x".repeat(payload_bytes));
        let ev = board.append_transcript(&NewTranscriptEvent {
            goal_id: goal_id.clone(),
            process_id: process_id.clone(),
            kind: TranscriptKind::Text,
            payload_json: payload,
        })?;
        assert!(ev.seq >= 1);
        Ok(())
    }

    fn seqs(events: &[TranscriptEvent]) -> Vec<i64> {
        events.iter().map(|ev| ev.seq).collect()
    }

    fn view_json(event: &TranscriptEvent) -> String {
        let payload = serde_json::from_str::<serde_json::Value>(&event.payload_json)
            .unwrap_or(serde_json::Value::Null);
        serde_json::json!({
            "goal_id": event.goal_id.to_string(),
            "seq": event.seq,
            "process_id": event.process_id.to_string(),
            "kind": event.kind.as_str(),
            "payload": payload,
            "created_at": event.created_at,
        })
        .to_string()
    }

    fn page_body_len(events: &[TranscriptEvent]) -> usize {
        let items: Vec<String> = events.iter().map(view_json).collect();
        format!("[{}]", items.join(",")).len()
    }

    #[test]
    fn forward_before_and_tail_are_exclusive_and_ascending() -> TestResult {
        let (_dir, mut board, goal_id, process_id) = setup()?;
        for _ in 0..8 {
            append(&mut board, &goal_id, &process_id, 8)?;
        }
        let after = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::After(2),
                limit: 3,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert_eq!(seqs(&after), vec![3, 4, 5]);

        let before = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Before(7),
                limit: 3,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert_eq!(seqs(&before), vec![4, 5, 6]);

        let tail = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Tail,
                limit: 4,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert_eq!(seqs(&tail), vec![5, 6, 7, 8]);

        let empty_tail = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Before(1),
                limit: 4,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert!(empty_tail.is_empty());
        Ok(())
    }

    #[test]
    fn enforces_limit_and_byte_budget_across_selectors() -> TestResult {
        let (_dir, mut board, goal_id, process_id) = setup()?;
        for _ in 0..6 {
            append(&mut board, &goal_id, &process_id, 20)?;
        }
        let two = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Tail,
                limit: 2,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert_eq!(seqs(&two), vec![5, 6]);
        let budget = page_body_len(&two);

        let capped = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Tail,
                limit: 100,
                max_bytes: budget,
            },
        )?;
        assert_eq!(seqs(&capped), vec![5, 6]);
        assert!(page_body_len(&capped) <= budget);

        // Limit clamp at MAX_PAGE_LIMIT still holds; count budget stops first as well.
        let before = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Before(6),
                limit: 2,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert_eq!(seqs(&before), vec![4, 5]);

        // A budget too small to even hold the truncation summary yields an empty page.
        let strict = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Tail,
                limit: 5,
                max_bytes: 1,
            },
        )?;
        assert!(strict.is_empty());
        Ok(())
    }

    #[test]
    fn validates_cursors_limits_and_goal_existence() -> TestResult {
        let (_dir, mut board, goal_id, process_id) = setup()?;
        append(&mut board, &goal_id, &process_id, 4)?;
        for query in [
            TranscriptPageQuery {
                page: TranscriptPage::After(-1),
                limit: 1,
                max_bytes: 1,
            },
            TranscriptPageQuery {
                page: TranscriptPage::Before(0),
                limit: 1,
                max_bytes: 1,
            },
            TranscriptPageQuery {
                page: TranscriptPage::Tail,
                limit: 0,
                max_bytes: 1,
            },
            TranscriptPageQuery {
                page: TranscriptPage::Tail,
                limit: 1,
                max_bytes: 0,
            },
        ] {
            assert!(matches!(
                board.list_transcript_page(&goal_id, &query),
                Err(BoardError::Validation(_))
            ));
        }
        let missing: GoalId = "goal-missing".parse()?;
        assert!(matches!(
            board.list_transcript_page(
                &missing,
                &TranscriptPageQuery {
                    page: TranscriptPage::Tail,
                    limit: 1,
                    max_bytes: 8,
                }
            ),
            Err(BoardError::NotFound(_))
        ));
        Ok(())
    }

    #[test]
    fn reverse_and_forward_pages_stay_under_one_mib_of_serialized_json() -> TestResult {
        let (_dir, mut board, goal_id, process_id) = setup()?;
        for _ in 0..1007 {
            append(&mut board, &goal_id, &process_id, 2000)?;
        }

        let mut cursor = 1008_i64;
        let mut rev_seqs = Vec::new();
        let mut reverse_pages = 0_usize;
        while cursor > 1 {
            let page = board.list_transcript_page(
                &goal_id,
                &TranscriptPageQuery {
                    page: TranscriptPage::Before(cursor),
                    limit: 500,
                    max_bytes: DEFAULT_MAX_PAGE_BYTES,
                },
            )?;
            assert!(
                !page.is_empty(),
                "reverse page stalled at before_seq={cursor}"
            );
            assert!(page.windows(2).all(|pair| pair[0].seq < pair[1].seq));
            assert!(page.last().is_some_and(|ev| ev.seq < cursor));
            let body = page_body_len(&page);
            assert!(
                body <= DEFAULT_MAX_PAGE_BYTES,
                "reverse page body {body} exceeds 1 MiB"
            );
            if reverse_pages == 0 {
                assert!(
                    page.len() < MAX_PAGE_LIMIT as usize,
                    "byte budget must bind before the 500-event limit"
                );
            }
            rev_seqs.extend(page.iter().map(|ev| ev.seq));
            cursor = page.first().map_or(1, |ev| ev.seq);
            reverse_pages += 1;
            assert!(reverse_pages <= 20);
        }
        rev_seqs.sort_unstable();
        assert_eq!(rev_seqs, (1..=1007).collect::<Vec<_>>());

        let mut cursor = 0_i64;
        let mut fwd_seqs = Vec::new();
        loop {
            let page = board.list_transcript_page(
                &goal_id,
                &TranscriptPageQuery {
                    page: TranscriptPage::After(cursor),
                    limit: 500,
                    max_bytes: DEFAULT_MAX_PAGE_BYTES,
                },
            )?;
            if page.is_empty() {
                break;
            }
            assert!(page.windows(2).all(|pair| pair[0].seq < pair[1].seq));
            let body = page_body_len(&page);
            assert!(
                body <= DEFAULT_MAX_PAGE_BYTES,
                "forward page body {body} exceeds 1 MiB"
            );
            fwd_seqs.extend(page.iter().map(|ev| ev.seq));
            let next = page.last().map_or(cursor, |ev| ev.seq);
            assert!(next > cursor, "forward cursor must advance");
            cursor = next;
            assert!(fwd_seqs.len() <= 1007);
        }
        assert_eq!(fwd_seqs, (1..=1007).collect::<Vec<_>>());
        Ok(())
    }

    #[test]
    fn oversized_event_uses_placeholder_and_cursors_cross_both_directions() -> TestResult {
        let (_dir, mut board, goal_id, process_id) = setup()?;
        for index in 1..=1007 {
            let bytes = if index == 501 { 1_100_000 } else { 200 };
            append(&mut board, &goal_id, &process_id, bytes)?;
        }

        let after = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::After(500),
                limit: 500,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert!(
            !after.is_empty(),
            "forward cursor stalled at oversized event"
        );
        assert_eq!(after[0].seq, 501);
        assert_eq!(after[0].kind, TranscriptKind::Text);
        assert_eq!(after[0].process_id, process_id);
        let marker: String = serde_json::from_str(&after[0].payload_json)?;
        assert!(marker.contains("truncated"), "{marker}");
        assert!(marker.contains("original payload"), "{marker}");
        assert!(after.iter().any(|ev| ev.seq == 502));
        assert!(page_body_len(&after) <= DEFAULT_MAX_PAGE_BYTES);

        let before = board.list_transcript_page(
            &goal_id,
            &TranscriptPageQuery {
                page: TranscriptPage::Before(502),
                limit: 500,
                max_bytes: DEFAULT_MAX_PAGE_BYTES,
            },
        )?;
        assert!(
            !before.is_empty(),
            "reverse cursor stalled at oversized event"
        );
        let marker_event = before
            .iter()
            .find(|ev| ev.seq == 501)
            .ok_or("reverse page must contain seq 501 placeholder")?;
        assert_eq!(marker_event.kind, TranscriptKind::Text);
        assert_eq!(marker_event.process_id, process_id);
        let marker: String = serde_json::from_str(&marker_event.payload_json)?;
        assert!(marker.contains("truncated"), "{marker}");
        assert!(page_body_len(&before) <= DEFAULT_MAX_PAGE_BYTES);

        let mut cursor = 0_i64;
        let mut fwd_seqs = Vec::new();
        loop {
            let page = board.list_transcript_page(
                &goal_id,
                &TranscriptPageQuery {
                    page: TranscriptPage::After(cursor),
                    limit: 500,
                    max_bytes: DEFAULT_MAX_PAGE_BYTES,
                },
            )?;
            if page.is_empty() {
                break;
            }
            assert!(page_body_len(&page) <= DEFAULT_MAX_PAGE_BYTES);
            fwd_seqs.extend(page.iter().map(|ev| ev.seq));
            let next = page.last().map_or(cursor, |ev| ev.seq);
            assert!(next > cursor, "forward cursor must advance");
            cursor = next;
            assert!(fwd_seqs.len() <= 1007);
        }
        assert_eq!(fwd_seqs, (1..=1007).collect::<Vec<_>>());

        let mut cursor = 1008_i64;
        let mut rev_seqs = Vec::new();
        while cursor > 1 {
            let page = board.list_transcript_page(
                &goal_id,
                &TranscriptPageQuery {
                    page: TranscriptPage::Before(cursor),
                    limit: 500,
                    max_bytes: DEFAULT_MAX_PAGE_BYTES,
                },
            )?;
            assert!(
                !page.is_empty(),
                "reverse page stalled at before_seq={cursor}"
            );
            assert!(page_body_len(&page) <= DEFAULT_MAX_PAGE_BYTES);
            rev_seqs.extend(page.iter().map(|ev| ev.seq));
            cursor = page.first().map_or(1, |ev| ev.seq);
            assert!(rev_seqs.len() <= 1007);
        }
        rev_seqs.sort_unstable();
        assert_eq!(rev_seqs, (1..=1007).collect::<Vec<_>>());
        Ok(())
    }
}
