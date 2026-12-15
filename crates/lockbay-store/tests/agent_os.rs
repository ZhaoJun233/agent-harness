use lockbay_core::{
    CapMask, ContextMode, GoalId, GoalState, IsolationMode, PermissionMode, ProcessId, ProcessKind,
    ProcessState, ReviewFinding, ReviewVerdict, ReviewVerdictStatus, TranscriptKind,
};
use lockbay_store::{
    AskStatus, Attempt, Blackboard, BoardError, NewGoal, NewGoalHandoff, NewProcess, NewProcessAsk,
    NewProcessVerdict, NewTask, NewTranscriptEvent, ProcessStatePatch,
    usage::{Charge, Limits},
};
use rusqlite::Connection;
use std::error::Error;
use tempfile::tempdir;

type TestResult = Result<(), Box<dyn Error>>;

fn gid(raw: &str) -> Result<GoalId, Box<dyn Error>> {
    Ok(raw.parse()?)
}

fn pid(raw: &str) -> Result<ProcessId, Box<dyn Error>> {
    Ok(raw.parse()?)
}

fn sample_goal(id: &str, ws: &str, mode: PermissionMode) -> Result<NewGoal, Box<dyn Error>> {
    Ok(NewGoal {
        goal_id: gid(id)?,
        workspace_id: ws.into(),
        title: format!("Goal {id}"),
        prompt: format!("Deliver {id}"),
        permission_mode: mode,
        isolation_mode: IsolationMode::Worktree,
        model_name: Some("Claude Opus 4.6".into()),
        reasoning_effort: Some("high".into()),
        reference_dirs: vec!["/ref/a".into(), "/ref/a".into(), "/ref/b".into()],
        usage_limits: Limits {
            tokens: Some(100),
            cost: Some(Charge {
                currency: "USD".into(),
                minor: 500,
            }),
        },
    })
}

fn root_proc(goal: &str, proc_id: &str) -> Result<NewProcess, Box<dyn Error>> {
    Ok(NewProcess {
        process_id: pid(proc_id)?,
        goal_id: gid(goal)?,
        parent_id: None,
        kind: ProcessKind::Root,
        isolation_mode: IsolationMode::Worktree,
        context_mode: ContextMode::Persistent,
        cap_mask: CapMask::for_kind(ProcessKind::Root),
        depth: 0,
        generation: 1,
        preset_id: "claude".into(),
        model_name: Some("Claude Opus 4.6".into()),
        reasoning_effort: Some("high".into()),
        worktree_path: Some(".lockbay/worktrees/root".into()),
    })
}

fn child_proc(
    goal: &str,
    parent: &str,
    proc_id: &str,
    kind: ProcessKind,
) -> Result<NewProcess, Box<dyn Error>> {
    Ok(NewProcess {
        process_id: pid(proc_id)?,
        goal_id: gid(goal)?,
        parent_id: Some(pid(parent)?),
        kind,
        isolation_mode: kind.default_isolation(),
        context_mode: kind.default_context_mode(),
        cap_mask: CapMask::for_kind(kind),
        depth: 1,
        generation: 1,
        preset_id: "codex".into(),
        model_name: Some("GPT-5.3-Codex".into()),
        reasoning_effort: Some("xhigh".into()),
        worktree_path: (kind == ProcessKind::Worker)
            .then(|| format!(".lockbay/worktrees/{proc_id}")),
    })
}

#[test]
fn strict_constraints_and_foreign_keys_are_enforced_by_sqlite() -> TestResult {
    let dir = tempdir()?;
    let db_path = dir.path().join("board.db");
    let mut board = Blackboard::new(&db_path)?;
    board.create_goal(&sample_goal("goal-1", "ws-1", PermissionMode::Auto)?)?;
    board.create_process(&root_proc("goal-1", "proc-root")?)?;

    let conn = Connection::open(&db_path)?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;

    // STRICT rejects wrong column type (text in integer column).
    assert!(
        conn.execute(
            "UPDATE goals SET generation = 'not-an-int' WHERE goal_id = 'goal-1';",
            []
        )
        .is_err()
    );
    // CHECK rejects invalid enum value.
    assert!(
        conn.execute(
            "UPDATE goals SET state = 'BOGUS' WHERE goal_id = 'goal-1';",
            []
        )
        .is_err()
    );
    // CHECK rejects Probe with a worktree_path.
    assert!(
        conn.execute(
            "INSERT INTO processes (process_id,goal_id,parent_id,kind,state,isolation_mode,\
             context_mode,cap_mask,depth,generation,preset_id,worktree_path,created_at,updated_at) \
             VALUES ('p-bad','goal-1','proc-root','probe','STARTING','shared_read_only','inherit',\
             0,1,1,'claude','/tmp/wt','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');",
            []
        )
        .is_err()
    );
    // CHECK rejects Reviewer with non-fresh context.
    assert!(
        conn.execute(
            "INSERT INTO processes (process_id,goal_id,parent_id,kind,state,isolation_mode,\
             context_mode,cap_mask,depth,generation,preset_id,worktree_path,created_at,updated_at) \
             VALUES ('r-bad','goal-1','proc-root','reviewer','STARTING','shared_read_only',\
             'inherit',0,1,1,'claude',NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');",
            []
        )
        .is_err()
    );
    // CHECK rejects handoff skipping generation 1 -> 3.
    assert!(
        conn.execute(
            "INSERT INTO goal_handoffs (handoff_id,goal_id,from_generation,to_generation,\
             reason,snapshot_json,created_at) \
             VALUES ('h-bad','goal-1',1,3,'skip','{}','2026-01-01T00:00:00Z');",
            []
        )
        .is_err()
    );
    // CHECK rejects ANSWERED ask without answer/answered_at.
    assert!(
        conn.execute(
            "INSERT INTO process_asks (ask_id,goal_id,from_process_id,question,escalated_to_user,\
             status,created_at) VALUES ('a-bad','goal-1','proc-root','q?',0,'ANSWERED',\
             '2026-01-01T00:00:00Z');",
            []
        )
        .is_err()
    );
    // FOREIGN KEY rejects orphan transcript event.
    assert!(
        conn.execute(
            "INSERT INTO process_transcript_events (goal_id,seq,process_id,kind,payload_json,created_at) \
             VALUES ('missing-goal',1,'proc-root','text','{}','2026-01-01T00:00:00Z');",
            []
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn multi_goal_parallel_isolation_and_generation_handoffs() -> TestResult {
    let dir = tempdir()?;
    let mut board = Blackboard::new(&dir.path().join("board.db"))?;

    // FullAccess requires Worktree isolation.
    let bad_goal = NewGoal {
        isolation_mode: IsolationMode::SharedReadWrite,
        ..sample_goal("goal-bad", "ws-1", PermissionMode::FullAccess)?
    };
    assert!(matches!(
        board.create_goal(&bad_goal),
        Err(BoardError::Validation(_))
    ));

    let g1 = board.create_goal(&sample_goal("goal-a", "ws-1", PermissionMode::Auto)?)?;
    let g2 = board.create_goal(&sample_goal("goal-b", "ws-1", PermissionMode::FullAccess)?)?;
    let g3 = board.create_goal(&sample_goal("goal-c", "ws-2", PermissionMode::Ask)?)?;
    assert_eq!(g1.reference_dirs, vec!["/ref/a", "/ref/b"]);
    assert_eq!(g1.model_name.as_deref(), Some("Claude Opus 4.6"));
    assert_eq!(g1.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(g1.generation, 1);
    assert_eq!(g2.permission_mode, PermissionMode::FullAccess);
    assert_eq!(board.list_goals(Some("ws-1"))?.len(), 2);
    assert_eq!(board.list_goals(Some("ws-2"))?.len(), 1);
    assert_eq!(board.list_goals(None)?.len(), 3);
    assert_eq!(g3.state, GoalState::Active);

    // Handoff generation 1 -> 2 -> 3 atomically updates goals.generation.
    let h1 = board.record_goal_handoff(&NewGoalHandoff {
        handoff_id: "ho-1".into(),
        goal_id: g1.goal_id.clone(),
        reason: "context_threshold_80pct".into(),
        snapshot_json: r#"{"summary":"phase 1 done"}"#.into(),
    })?;
    assert_eq!((h1.from_generation, h1.to_generation), (1, 2));
    assert_eq!(board.get_goal(&g1.goal_id)?.ok_or("missing")?.generation, 2);

    let h2 = board.record_goal_handoff(&NewGoalHandoff {
        handoff_id: "ho-2".into(),
        goal_id: g1.goal_id.clone(),
        reason: "crash_recovery".into(),
        snapshot_json: r#"{"summary":"recovered"}"#.into(),
    })?;
    assert_eq!((h2.from_generation, h2.to_generation), (2, 3));
    assert_eq!(board.list_goal_handoffs(&g1.goal_id)?.len(), 2);
    assert_eq!(board.latest_goal_handoff(&g1.goal_id)?, Some(h2));
    // Parallel goal-b remains untouched at generation 1.
    assert_eq!(board.get_goal(&g2.goal_id)?.ok_or("missing")?.generation, 1);

    // State transition & permission checks.
    let updated_perm = board.update_goal_permission(&g1.goal_id, PermissionMode::AcceptEdits)?;
    assert_eq!(updated_perm.permission_mode, PermissionMode::AcceptEdits);
    let reviewing = board.update_goal_state(&g1.goal_id, GoalState::Reviewing)?;
    assert_eq!(reviewing.state, GoalState::Reviewing);
    let done = board.update_goal_state(&g1.goal_id, GoalState::Completed)?;
    assert_eq!(done.state, GoalState::Completed);
    assert!(matches!(
        board.update_goal_state(&g1.goal_id, GoalState::Active),
        Err(BoardError::Conflict(_))
    ));
    assert!(matches!(
        board.update_goal_permission(&g1.goal_id, PermissionMode::Auto),
        Err(BoardError::Conflict(_))
    ));
    assert!(matches!(
        board.record_goal_handoff(&NewGoalHandoff {
            handoff_id: "ho-3".into(),
            goal_id: g1.goal_id.clone(),
            reason: "late".into(),
            snapshot_json: "{}".into(),
        }),
        Err(BoardError::Conflict(_))
    ));
    Ok(())
}

#[test]
fn process_tree_verdicts_and_bidirectional_asks() -> TestResult {
    let dir = tempdir()?;
    let mut board = Blackboard::new(&dir.path().join("board.db"))?;
    let goal = board.create_goal(&sample_goal("goal-tree", "ws-1", PermissionMode::Auto)?)?;
    let root = board.create_process(&root_proc("goal-tree", "proc-root")?)?;
    let worker = board.create_process(&child_proc(
        "goal-tree",
        "proc-root",
        "proc-w1",
        ProcessKind::Worker,
    )?)?;
    let probe = board.create_process(&child_proc(
        "goal-tree",
        "proc-root",
        "proc-p1",
        ProcessKind::Probe,
    )?)?;
    let reviewer = board.create_process(&child_proc(
        "goal-tree",
        "proc-root",
        "proc-rev1",
        ProcessKind::Reviewer,
    )?)?;

    // Reject escalated CapMask on Probe.
    let bad_probe = NewProcess {
        cap_mask: CapMask::for_kind(ProcessKind::Probe) | CapMask::WRITE,
        ..child_proc("goal-tree", "proc-root", "proc-p2", ProcessKind::Probe)?
    };
    assert!(matches!(
        board.create_process(&bad_probe),
        Err(BoardError::Validation(_))
    ));

    // Tree queries return depth-ordered hierarchy and direct children.
    let tree = board.list_processes(&goal.goal_id)?;
    assert_eq!(tree.len(), 4);
    assert_eq!(tree[0].process_id, root.process_id);
    assert_eq!(board.list_child_processes(&root.process_id)?.len(), 3);

    // Lifecycle transitions including WaitingInput and Reaped absorption.
    let running = board.update_process_state(
        &worker.process_id,
        &ProcessStatePatch {
            next_state: ProcessState::Running,
            worktree_path: None,
            snapshot_commit: None,
            exit_summary: None,
        },
    )?;
    assert_eq!(running.state, ProcessState::Running);

    let waiting = board.update_process_state(
        &worker.process_id,
        &ProcessStatePatch {
            next_state: ProcessState::WaitingInput,
            worktree_path: None,
            snapshot_commit: None,
            exit_summary: None,
        },
    )?;
    assert_eq!(waiting.state, ProcessState::WaitingInput);

    // Bidirectional ask_parent -> escalate -> reply -> reject double reply.
    let ask = board.create_ask(&NewProcessAsk {
        ask_id: "ask-1".into(),
        goal_id: goal.goal_id.clone(),
        from_process_id: worker.process_id.clone(),
        to_process_id: Some(root.process_id.clone()),
        question: "Should we preserve legacy v1 endpoint?".into(),
    })?;
    assert_eq!(ask.status, AskStatus::Open);
    assert!(!ask.escalated_to_user);
    let escalated = board.escalate_ask("ask-1")?;
    assert!(escalated.escalated_to_user);
    assert_eq!(board.list_asks(&goal.goal_id, true)?.len(), 1);

    let answered = board.reply_ask("ask-1", "Yes, preserve 100% v1 compatibility.")?;
    assert_eq!(answered.status, AskStatus::Answered);
    assert!(answered.answered_at.is_some());
    assert!(board.list_asks(&goal.goal_id, true)?.is_empty());
    assert!(matches!(
        board.reply_ask("ask-1", "duplicate"),
        Err(BoardError::Conflict(_))
    ));

    // Probe open ask cancelled cleanly.
    board.create_ask(&NewProcessAsk {
        ask_id: "ask-2".into(),
        goal_id: goal.goal_id.clone(),
        from_process_id: probe.process_id.clone(),
        to_process_id: Some(root.process_id.clone()),
        question: "Which crate owns tokens?".into(),
    })?;
    assert_eq!(board.cancel_open_asks(&probe.process_id)?, 1);

    // Resume -> Completed -> Reaped, then reject transition out of Reaped.
    board.update_process_state(
        &worker.process_id,
        &ProcessStatePatch {
            next_state: ProcessState::Running,
            worktree_path: None,
            snapshot_commit: None,
            exit_summary: None,
        },
    )?;
    let completed = board.update_process_state(
        &worker.process_id,
        &ProcessStatePatch {
            next_state: ProcessState::Completed,
            worktree_path: None,
            snapshot_commit: Some("deadbeef1234".into()),
            exit_summary: Some("implemented feature".into()),
        },
    )?;
    assert_eq!(completed.snapshot_commit.as_deref(), Some("deadbeef1234"));
    let reaped = board.update_process_state(
        &worker.process_id,
        &ProcessStatePatch {
            next_state: ProcessState::Reaped,
            worktree_path: None,
            snapshot_commit: None,
            exit_summary: None,
        },
    )?;
    assert_eq!(reaped.state, ProcessState::Reaped);
    assert!(matches!(
        board.update_process_state(
            &worker.process_id,
            &ProcessStatePatch {
                next_state: ProcessState::Running,
                worktree_path: None,
                snapshot_commit: None,
                exit_summary: None,
            }
        ),
        Err(BoardError::Conflict(_))
    ));

    // Only Reviewer may submit verdict; NEEDS_FIX requires findings.
    assert!(matches!(
        board.record_verdict(&NewProcessVerdict {
            verdict_id: "v-bad-role".into(),
            goal_id: goal.goal_id.clone(),
            reviewer_process_id: worker.process_id.clone(),
            target_process_id: Some(worker.process_id.clone()),
            verdict: ReviewVerdict {
                status: ReviewVerdictStatus::Pass,
                summary: "self-approve".into(),
                findings: vec![],
            },
            snapshot_commit: None,
        }),
        Err(BoardError::Validation(_))
    ));
    let v1 = board.record_verdict(&NewProcessVerdict {
        verdict_id: "v-1".into(),
        goal_id: goal.goal_id.clone(),
        reviewer_process_id: reviewer.process_id.clone(),
        target_process_id: Some(worker.process_id.clone()),
        verdict: ReviewVerdict {
            status: ReviewVerdictStatus::NeedsFix,
            summary: "1 missing edge case".into(),
            findings: vec![ReviewFinding {
                severity: "medium".into(),
                location: Some("src/lib.rs:42".into()),
                message: "handle empty input".into(),
            }],
        },
        snapshot_commit: Some("deadbeef1234".into()),
    })?;
    assert_eq!(v1.verdict.status, ReviewVerdictStatus::NeedsFix);
    assert_eq!(board.list_verdicts(&goal.goal_id)?.len(), 1);
    Ok(())
}

#[test]
fn transcript_cursor_pagination_and_goal_process_usage_rollup() -> TestResult {
    let dir = tempdir()?;
    let mut board = Blackboard::new(&dir.path().join("board.db"))?;
    let g1 = board.create_goal(&sample_goal("goal-1", "ws-1", PermissionMode::Auto)?)?;
    let g2 = board.create_goal(&sample_goal("goal-2", "ws-1", PermissionMode::Auto)?)?;
    let r1 = board.create_process(&root_proc("goal-1", "proc-r1")?)?;
    let w1 = board.create_process(&child_proc(
        "goal-1",
        "proc-r1",
        "proc-w1",
        ProcessKind::Worker,
    )?)?;
    let r2 = board.create_process(&root_proc("goal-2", "proc-r2")?)?;

    // Append 8 transcript events across kinds on goal-1 and 1 isolated event on goal-2.
    let kinds = [
        TranscriptKind::Thinking,
        TranscriptKind::Text,
        TranscriptKind::ToolCall,
        TranscriptKind::ToolResult,
        TranscriptKind::Diff,
        TranscriptKind::Status,
        TranscriptKind::Verdict,
        TranscriptKind::Handoff,
    ];
    for (idx, kind) in kinds.iter().enumerate() {
        let ev = board.append_transcript(&NewTranscriptEvent {
            goal_id: g1.goal_id.clone(),
            process_id: if idx % 2 == 0 {
                r1.process_id.clone()
            } else {
                w1.process_id.clone()
            },
            kind: *kind,
            payload_json: format!(r#"{{"index":{idx}}}"#),
        })?;
        assert_eq!(ev.seq, i64::try_from(idx + 1)?);
    }
    let g2_ev = board.append_transcript(&NewTranscriptEvent {
        goal_id: g2.goal_id.clone(),
        process_id: r2.process_id.clone(),
        kind: TranscriptKind::Text,
        payload_json: r#"{"other":true}"#.into(),
    })?;
    assert_eq!(g2_ev.seq, 1);

    // Cursor pagination with limit=3 yields exact sequence 1..=8 with no duplicates or gaps.
    let mut cursor = 0_i64;
    let mut seen = Vec::new();
    loop {
        let page = board.list_transcript_after(&g1.goal_id, cursor, 3)?;
        if page.is_empty() {
            break;
        }
        for item in page {
            seen.push(item.seq);
            cursor = item.seq;
        }
    }
    assert_eq!(seen, vec![1, 2, 3, 4, 5, 6, 7, 8]);
    assert_eq!(board.latest_transcript_seq(&g1.goal_id)?, 8);
    assert!(matches!(
        board.list_transcript_after(&g1.goal_id, -1, 10),
        Err(BoardError::Validation(_))
    ));
    assert!(matches!(
        board.list_transcript_after(&g1.goal_id, 0, 0),
        Err(BoardError::Validation(_))
    ));

    // Goal/process usage metering rolls up across root + worker while preserving legacy task usage.
    let u1 = board.admit_process_usage(&g1.goal_id, &r1.process_id, "req-r1")?;
    assert!(u1.pending());
    assert!(
        board
            .admit_process_usage(&g1.goal_id, &w1.process_id, "req-w1")
            .is_err()
    );
    let u2 = board.settle_process_usage(
        &r1.process_id,
        "req-r1",
        Some(40),
        Some(Charge {
            currency: "USD".into(),
            minor: 200,
        }),
    )?;
    assert!(!u2.pending() && !u2.exhausted());
    assert_eq!(u2.tokens, Some(40));

    board.admit_process_usage(&g1.goal_id, &w1.process_id, "req-w1")?;
    let u3 = board.settle_process_usage(
        &w1.process_id,
        "req-w1",
        Some(60),
        Some(Charge {
            currency: "USD".into(),
            minor: 300,
        }),
    )?;
    assert!(u3.exhausted());
    assert_eq!(u3.tokens, Some(100));
    assert_eq!(u3.costs["USD"], 500);
    // Exhausted goal rejects new admissions.
    assert!(matches!(
        board.admit_process_usage(&g1.goal_id, &r1.process_id, "req-over"),
        Err(BoardError::Conflict(_))
    ));
    // Per-process breakdown matches individual process queries.
    let root_u = board.process_usage(&r1.process_id)?;
    let worker_u = board.process_usage(&w1.process_id)?;
    assert_eq!(root_u.tokens, Some(40));
    assert_eq!(worker_u.tokens, Some(60));
    let by_proc = board.goal_usage_by_process(&g1.goal_id)?;
    assert_eq!(by_proc.len(), 2);
    assert_eq!(by_proc[r1.process_id.as_str()], root_u);
    assert_eq!(by_proc[w1.process_id.as_str()], worker_u);

    // Coexistence check: legacy tasks + usage continue operating with zero interference.
    board.create_metered(
        &NewTask {
            task_id: "legacy-task-1".into(),
            title: "Legacy".into(),
            prompt: "Keep working".into(),
            design_assets: None,
            verify_cmd: None,
            depends_on: vec![],
        },
        &Limits {
            tokens: Some(50),
            cost: None,
        },
    )?;
    board.claim("agent-1", &[])?;
    let attempt = Attempt {
        task: "legacy-task-1".into(),
        agent: "agent-1".into(),
        number: 1,
    };
    board.admit(&attempt, "legacy-req-1")?;
    let legacy_u = board.settle("legacy-task-1", "legacy-req-1", Some(25), None)?;
    assert_eq!(legacy_u.tokens, Some(25));
    assert!(!legacy_u.exhausted());
    assert_eq!(board.goal_usage(&g1.goal_id)?.tokens, Some(100));
    Ok(())
}

#[test]
fn partial_usage_settlement_overflow_safety_and_core_json_roundtrip() -> TestResult {
    // Verify lockbay-core serde JSON wire spelling & strict SafeId deserialization validation.
    let g_id: GoalId = serde_json::from_str(r#""goal-01j""#)?;
    assert_eq!(g_id.as_str(), "goal-01j");
    assert!(serde_json::from_str::<GoalId>(r#""CON""#).is_err());
    assert!(serde_json::from_str::<ProcessId>(r#""../bad""#).is_err());
    assert_eq!(serde_json::to_string(&ProcessKind::Probe)?, r#""probe""#);
    assert_eq!(
        serde_json::to_string(&PermissionMode::FullAccess)?,
        r#""full_access""#
    );
    assert_eq!(
        serde_json::to_string(&ProcessState::WaitingInput)?,
        r#""WAITING_INPUT""#
    );
    assert_eq!(
        serde_json::to_string(&TranscriptKind::ToolResult)?,
        r#""tool_result""#
    );

    let dir = tempdir()?;
    let mut board = Blackboard::new(&dir.path().join("board.db"))?;
    let mut g = sample_goal("goal-big", "ws-1", PermissionMode::Auto)?;
    g.usage_limits = Limits {
        tokens: Some(i64::MAX),
        cost: Some(Charge {
            currency: "USD".into(),
            minor: 1000,
        }),
    };
    let goal = board.create_goal(&g)?;
    let root = board.create_process(&root_proc("goal-big", "proc-big")?)?;

    // Partial settlement (tokens first, cost second), duplicate idempotency, conflict & currency checks.
    board.admit_process_usage(&goal.goal_id, &root.process_id, "r1")?;
    let part = board.settle_process_usage(&root.process_id, "r1", Some(i64::MAX - 1), None)?;
    assert!(part.pending() && !part.exhausted());
    assert!(
        board
            .settle_process_usage(&root.process_id, "r1", Some(1), None)
            .is_err()
    );
    assert!(
        board
            .settle_process_usage(
                &root.process_id,
                "r1",
                None,
                Some(Charge {
                    currency: "EUR".into(),
                    minor: 10,
                }),
            )
            .is_err()
    );
    let full = board.settle_process_usage(
        &root.process_id,
        "r1",
        None,
        Some(Charge {
            currency: "USD".into(),
            minor: 10,
        }),
    )?;
    assert!(!full.pending() && !full.exhausted());
    // Duplicate settlement is idempotent.
    assert_eq!(
        board.settle_process_usage(
            &root.process_id,
            "r1",
            Some(i64::MAX - 1),
            Some(Charge {
                currency: "USD".into(),
                minor: 10,
            }),
        )?,
        full
    );
    // Second request pushes tokens to i64::MAX -> exhausted.
    board.admit_process_usage(&goal.goal_id, &root.process_id, "r2")?;
    let hit = board.settle_process_usage(
        &root.process_id,
        "r2",
        Some(1),
        Some(Charge {
            currency: "USD".into(),
            minor: 5,
        }),
    )?;
    assert!(hit.exhausted());
    assert_eq!(hit.tokens, Some(i128::from(i64::MAX)));

    // Unbounded goal verifies i128 aggregation above i64::MAX without wrapping.
    let mut g_unbounded = sample_goal("goal-max", "ws-1", PermissionMode::Auto)?;
    g_unbounded.usage_limits = Limits::default();
    let goal2 = board.create_goal(&g_unbounded)?;
    let root2 = board.create_process(&root_proc("goal-max", "proc-max")?)?;
    board.admit_process_usage(&goal2.goal_id, &root2.process_id, "m1")?;
    board.settle_process_usage(&root2.process_id, "m1", Some(i64::MAX), None)?;
    board.admit_process_usage(&goal2.goal_id, &root2.process_id, "m2")?;
    let summed = board.settle_process_usage(&root2.process_id, "m2", Some(1), None)?;
    assert_eq!(summed.tokens, Some(i128::from(i64::MAX) + 1));
    Ok(())
}
