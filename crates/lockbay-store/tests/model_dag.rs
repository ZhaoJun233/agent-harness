use lockbay_store::{Attempt, Blackboard, BoardError, NewTask, Step, TaskStatus};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn task(id: &str, parents: &[&str]) -> NewTask {
    NewTask {
        task_id: id.into(),
        title: id.into(),
        prompt: "fixture".into(),
        verify_cmd: None,
        design_assets: None,
        depends_on: parents.iter().map(|parent| (*parent).into()).collect(),
    }
}

fn claim(board: &mut Blackboard, agent: &str, expected: &str) -> Result<Attempt> {
    let row = board.claim(agent, &[])?.ok_or("claim missing")?;
    assert_eq!(row.task_id, expected);
    assert_eq!(row.status, TaskStatus::Running);
    assert_eq!(row.assigned_agent_id.as_deref(), Some(agent));
    assert_eq!(row.attempt_count, 1);
    assert!(row.worktree_id.is_none());
    Ok(Attempt {
        task: row.task_id,
        agent: agent.into(),
        number: row.attempt_count,
    })
}

fn rejected(board: &mut Blackboard, owner: &Attempt, step: Step<'_>) -> Result {
    let before = board.list()?;
    assert!(matches!(
        board.advance(owner, step),
        Err(BoardError::Conflict(_))
    ));
    assert_eq!(board.list()?, before);
    Ok(())
}

fn finish(board: &mut Blackboard, owner: &Attempt, success: bool) -> Result {
    let bound = board.advance(
        owner,
        Step::Bind {
            path: "fixture",
            base: "base",
        },
    )?;
    assert_eq!(bound.worktree_id.as_ref(), Some(&owner.task));
    rejected(board, owner, Step::Defer)?;
    let verifying = board.advance(owner, Step::Verify)?;
    assert_eq!(verifying.status, TaskStatus::Verifying);
    let snapshot = success.then_some("tip");
    let row = board.advance(
        owner,
        Step::Finish {
            summary: "fixture",
            snapshot,
        },
    )?;
    assert_eq!(
        row.status,
        if success {
            TaskStatus::Completed
        } else {
            TaskStatus::Failed
        }
    );
    assert_eq!(row.snapshot_commit.as_deref(), snapshot);
    for step in [
        Step::Verify,
        Step::Wait,
        Step::NextRound,
        Step::Finish {
            summary: "late",
            snapshot: None,
        },
    ] {
        rejected(board, owner, step)?;
    }
    Ok(())
}

#[test]
fn both_parent_orders_gate_leaf_and_preserve_terminal_rows() -> Result {
    for reverse in [false, true] {
        for success in [false, true] {
            let temp = tempfile::tempdir()?;
            let mut board = Blackboard::new(&temp.path().join("tasks.db"))?;
            board.create(&task("left", &[]))?;
            board.create(&task("right", &[]))?;
            let leaf = board.create(&task("leaf", &["left", "right", "left"]))?;
            assert_eq!(leaf.depends_on, ["left", "right"]);
            let left = claim(&mut board, "one", "left")?;
            assert!(board.claim("one", &[])?.is_none());
            let right = claim(&mut board, "two", "right")?;
            assert!(board.claim("third", &[])?.is_none());
            let (first, second) = if reverse {
                (&right, &left)
            } else {
                (&left, &right)
            };
            finish(&mut board, first, true)?;
            assert!(board.claim("third", &[])?.is_none());
            assert_eq!(board.get("leaf")?.as_ref(), Some(&leaf));
            finish(&mut board, second, success)?;
            if !success {
                assert!(board.claim("third", &[])?.is_none());
                assert_eq!(board.get("leaf")?, Some(leaf));
                continue;
            }
            let owner = claim(&mut board, "one", "leaf")?;
            rejected(&mut board, &owner, Step::Resume)?;
            let waiting = board.advance(&owner, Step::Wait)?;
            assert_eq!(waiting.status, TaskStatus::WaitingApproval);
            rejected(&mut board, &owner, Step::Wait)?;
            rejected(&mut board, &owner, Step::Verify)?;
            assert_eq!(
                board.advance(&owner, Step::Resume)?.status,
                TaskStatus::Running
            );
            finish(&mut board, &owner, true)?;
            assert!(board.claim("third", &[])?.is_none());
        }
    }
    Ok(())
}
