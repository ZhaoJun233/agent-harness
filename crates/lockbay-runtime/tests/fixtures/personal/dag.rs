use super::{Result, Trace};
use lockbay_store::{
    Attempt, Blackboard, BoardError, NewTask, RetryPatch, Step, TaskRecord, TaskStatus,
};
use std::{collections::BTreeSet, path::Path};

fn event(trace: &mut Trace, action: &str, row: &TaskRecord) {
    trace.events.push(format!(
        "{action}:{}:{:?}:{}:{:?}:{:?}",
        row.task_id, row.assigned_agent_id, row.attempt_count, row.status, row.worktree_id
    ));
}
fn add(board: &mut Blackboard, id: &str, deps: &[String]) -> Result {
    board.create(&NewTask {
        task_id: id.into(),
        title: id.into(),
        prompt: "local".into(),
        design_assets: None,
        verify_cmd: None,
        depends_on: deps.to_vec(),
    })?;
    Ok(())
}
pub(super) fn graphs(
    slots: &[usize],
    mut seed: u32,
    root: &Path,
    trace: &mut Trace,
) -> Result<usize> {
    assert!(slots.len() >= 10 && (1..=4).all(|count| slots.contains(&count)));
    for (index, &width) in slots.iter().enumerate() {
        assert!((1..=4).contains(&width));
        trace.events.push(format!("graph:{index}:{width}"));
        let mut board = Blackboard::new(&root.join(format!("board-{index}.db")))?;
        add(&mut board, "root", &[])?;
        let children = (0..width + 1)
            .map(|child| format!("child-{child}"))
            .collect::<Vec<_>>();
        for child in &children {
            add(&mut board, child, &["root".into()])?;
        }
        add(&mut board, "leaf", &children)?;
        let mut claimed = BTreeSet::new();
        let mut completed = BTreeSet::new();
        let mut active = Vec::new();
        for _ in 0..1000 {
            for slot in 0..width {
                let agent = format!("agent-{slot}");
                if let Some(row) = board.claim(&agent, &[])? {
                    event(trace, "claim", &row);
                    assert!(claimed.insert(row.task_id.clone()));
                    assert!(row.depends_on.iter().all(|dep| completed.contains(dep)));
                    let attempt = Attempt {
                        task: row.task_id,
                        agent,
                        number: row.attempt_count,
                    };
                    let bound = board.advance(
                        &attempt,
                        Step::Bind {
                            path: "virtual",
                            base: "base",
                        },
                    )?;
                    event(trace, "bind", &bound);
                    active.push(attempt);
                } else {
                    trace.events.push(format!("claim:{agent}:empty"));
                }
            }
            if active.is_empty() {
                break;
            }
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let owner = active.remove(seed as usize % active.len());
            let done = board.advance(
                &owner,
                Step::Finish {
                    summary: "ok",
                    snapshot: Some("snapshot"),
                },
            )?;
            event(trace, "advance:finish", &done);
            trace.check(&owner.task, done.status, TaskStatus::Completed);
            completed.insert(owner.task);
        }
        trace.check("completed", completed.len(), children.len() + 2);
    }
    let mut board = Blackboard::new(&root.join("failed.db"))?;
    add(&mut board, "parent", &[])?;
    add(&mut board, "blocked", &["parent".into()])?;
    let row = board.claim("agent", &[])?.ok_or("missing parent")?;
    event(trace, "claim", &row);
    let old = Attempt {
        task: row.task_id,
        agent: "agent".into(),
        number: row.attempt_count,
    };
    let failed = board.advance(
        &old,
        Step::Finish {
            summary: "failed",
            snapshot: None,
        },
    )?;
    event(trace, "advance:failed", &failed);
    trace.check("failed parent", board.claim("other", &[])?.is_none(), true);
    let retry = board.retry(
        &old.task,
        &RetryPatch {
            prompt: "again".into(),
            verify_cmd: None,
        },
    )?;
    event(trace, "retry", &retry);
    let current = board.claim("agent", &[])?.ok_or("missing reclaim")?;
    event(trace, "reclaim", &current);
    assert_eq!(current.task_id, old.task);
    assert!(old.number < current.attempt_count);
    let stale = board.advance(&old, Step::Verify);
    trace.check(
        "reject old attempt",
        matches!(stale, Err(BoardError::Conflict(_))),
        true,
    );
    let after = board.get(&old.task)?.ok_or("missing task")?;
    assert_eq!(current, after);
    event(trace, "unchanged", &after);
    let owner = Attempt {
        number: current.attempt_count,
        ..old
    };
    event(
        trace,
        "advance:verify",
        &board.advance(&owner, Step::Verify)?,
    );
    Ok(slots.len() + 2)
}
