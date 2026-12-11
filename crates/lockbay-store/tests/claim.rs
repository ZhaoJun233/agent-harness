use lockbay_store::{Attempt, Blackboard, BoardError, NewTask, RetryPatch, Step, TaskStatus};
use std::{
    error::Error,
    sync::{Arc, Barrier},
    thread,
};

fn new(id: &str, deps: &[&str]) -> NewTask {
    NewTask {
        task_id: id.into(),
        title: id.into(),
        prompt: "p".into(),
        verify_cmd: None,
        design_assets: None,
        depends_on: deps.iter().map(|s| s.to_string()).collect(),
    }
}

#[test]
fn only_one_connection_claims_and_old_attempt_cannot_finish_a_retried_task()
-> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("board");
    let mut board = Blackboard::new(&db)?;
    board.create(&new("first", &[]))?;
    board.create(&new("child", &["first"]))?;
    let barrier = Arc::new(Barrier::new(4));
    let mut threads = vec![];
    for _ in 0..4 {
        let ready = barrier.clone();
        let mut db = Blackboard::new(&db)?;
        threads.push(thread::spawn(move || {
            ready.wait();
            db.claim("slot", &[])
        }));
    }
    let mut claimed = vec![];
    for t in threads {
        if let Some(row) = t.join().map_err(|_| "thread panic")?? {
            claimed.push(row);
        }
    }
    assert_eq!(claimed.len(), 1);
    let old = Attempt {
        task: "first".into(),
        agent: "slot".into(),
        number: 1,
    };
    board.advance(
        &old,
        Step::Finish {
            summary: "Cancelled",
            snapshot: None,
        },
    )?;
    board.retry(
        "first",
        &RetryPatch {
            prompt: "again".into(),
            verify_cmd: None,
        },
    )?;
    assert!(board.claim("slot", &["first".into()])?.is_none());
    assert_eq!(
        board.claim("slot", &[])?.ok_or("no claim")?.attempt_count,
        2
    );
    assert!(matches!(
        board.advance(
            &old,
            Step::Finish {
                summary: "stale",
                snapshot: None
            }
        ),
        Err(BoardError::Conflict(_))
    ));
    let current = Attempt { number: 2, ..old };
    board.advance(
        &current,
        Step::Bind {
            path: "worktree",
            base: "base",
        },
    )?;
    board.advance(&current, Step::Wait)?;
    assert!(board.advance(&current, Step::Verify).is_err());
    board.advance(&current, Step::Resume)?;
    board.advance(&current, Step::Verify)?;
    assert_eq!(
        board
            .advance(
                &current,
                Step::Finish {
                    summary: "ok",
                    snapshot: Some("sha")
                }
            )?
            .status,
        TaskStatus::Completed
    );
    assert_eq!(
        board.claim("other", &[])?.ok_or("child not ready")?.task_id,
        "child"
    );
    Ok(())
}
