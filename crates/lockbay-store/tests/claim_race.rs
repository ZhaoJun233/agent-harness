use lockbay_store::{Attempt, Blackboard, BoardError, NewTask, Step, TaskStatus};
use std::{error::Error, sync::Barrier, thread};

#[test]
fn concurrent_claim_survives_defer_and_verify_rounds() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("board.db");
    let mut left = Blackboard::new(&path)?;
    let mut right = Blackboard::new(&path)?;
    left.create(&NewTask {
        task_id: "leaf".into(),
        title: "leaf".into(),
        prompt: "local".into(),
        design_assets: None,
        verify_cmd: Some("cargo test".into()),
        depends_on: vec![],
    })?;
    let start = Barrier::new(2);
    let (first, second) = thread::scope(|scope| {
        let peer = scope.spawn(|| {
            start.wait();
            right.claim("right", &[])
        });
        start.wait();
        (left.claim("left", &[]), peer.join())
    });
    let claims = [first?, second.map_err(|_| "peer panicked")??];
    assert_eq!(claims.iter().flatten().count(), 1);
    let winner = claims.into_iter().flatten().next().ok_or("no claim")?;
    assert_eq!(right.get("leaf")?, Some(winner.clone()));
    let owner = Attempt {
        task: winner.task_id,
        agent: winner.assigned_agent_id.ok_or("missing owner")?,
        number: winner.attempt_count,
    };
    let deferred = left.advance(&owner, Step::Defer)?;
    assert_eq!(deferred.status, TaskStatus::Pending);
    assert_eq!(deferred.attempt_count, 0);
    assert!(deferred.assigned_agent_id.is_none());
    let next = right.claim("next", &[])?.ok_or("no reclaim")?;
    assert_eq!(next.attempt_count, 1);
    assert!(matches!(
        left.advance(&owner, Step::Wait),
        Err(BoardError::Conflict(_))
    ));
    assert_eq!(left.get("leaf")?, Some(next.clone()));
    let active = Attempt {
        task: next.task_id,
        agent: "next".into(),
        number: next.attempt_count,
    };
    right.advance(
        &active,
        Step::Bind {
            path: "local",
            base: "base",
        },
    )?;
    right.advance(&active, Step::Verify)?;
    assert!(left.claim("left", &[])?.is_none());
    right.advance(&active, Step::NextRound)?;
    right.advance(&active, Step::Verify)?;
    let done = right.advance(
        &active,
        Step::Finish {
            summary: "ok",
            snapshot: Some("tip"),
        },
    )?;
    assert_eq!(done.status, TaskStatus::Completed);
    assert!(matches!(
        left.advance(&active, Step::NextRound),
        Err(BoardError::Conflict(_))
    ));
    assert_eq!(left.get("leaf")?, Some(done));
    Ok(())
}
