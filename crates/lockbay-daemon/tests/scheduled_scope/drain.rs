use super::{Fallible, Notice, Preset, Status, TestResult, config, fixture, init_repo};
use lockbay_runtime::{ArtifactError, manual::Start};
use std::thread;

#[test]
fn drain_rejects_admission_until_the_worker_is_released() -> TestResult {
    let temp = tempfile::tempdir()?;
    init_repo(temp.path())?;
    let test = fixture(temp.path());
    let active = test.add("active", &[])?;
    test.hub.schedule(config(), test.ctx.clone())?;
    let pending = test.request(&active)?;
    let queued = test.add("queued", &[])?;
    let hub = test.hub.clone();
    let ctx = test.ctx.clone();
    let agent = "agent-2".parse()?;
    let check = || {
        hub.check(
            &agent,
            "git status".into(),
            (&ctx.root, &ctx.root),
            ctx.notify.clone(),
        )
    };
    drop(check()?);
    let stopper = hub.with_board(|| -> Fallible<_> {
        let stopping = hub.clone();
        let notify = ctx.notify.clone();
        let stopper = thread::spawn(move || stopping.stop_schedule(notify));
        loop {
            if let Notice::Resolved(reply) = test.next()? {
                assert_eq!(reply.request_id, pending.request_id);
                assert_eq!(reply.approved, Some(false));
                break;
            }
        }
        assert!(!hub.snapshot().orchestrator_running);
        assert_eq!(hub.counts(), (1, 0));
        assert!(matches!(check(), Err(ArtifactError::Conflict(_))));
        let manual = Start {
            use_worktree: false,
            preset_id: Preset::Custom,
            custom_cmd: config().custom_cmd,
            ..Default::default()
        };
        assert!(matches!(
            hub.start(&agent, manual, ctx.clone()),
            Err(ArtifactError::Conflict(_))
        ));
        assert!(matches!(
            hub.schedule(config(), ctx.clone()),
            Err(ArtifactError::Conflict(_))
        ));
        assert!(!stopper.is_finished());
        assert_eq!(hub.counts(), (1, 0));
        Ok(stopper)
    })?;
    assert!(
        !stopper
            .join()
            .map_err(|_| "stop panicked")?
            .orchestrator_running
    );
    assert_eq!(hub.counts(), (0, 0));
    drop(check()?);
    let mut cancelled = 0;
    for event in test.events.try_iter() {
        match event {
            Notice::Task(row) => {
                assert_eq!(row.task_id, active);
                if row.status == Status::Failed {
                    assert_eq!(row.summary_result.as_deref(), Some("Cancelled"));
                    cancelled += 1;
                }
            }
            Notice::Slot(_) => (),
            _ => return Err("unexpected approval during drain".into()),
        }
    }
    assert_eq!(cancelled, 1);
    let rows = test.board().list()?;
    assert!(
        rows.iter()
            .any(|row| row.task_id == active && row.status == Status::Failed)
    );
    assert!(rows.iter().any(|row| row.task_id == queued
        && row.status == Status::Pending
        && row.attempt_count == 0));
    hub.schedule(config(), ctx)?;
    test.request(&queued)?;
    Ok(())
}
