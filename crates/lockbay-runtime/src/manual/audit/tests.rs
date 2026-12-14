use super::super::*;
use crate::{audit::Audit, tasks::execution::Queue};
use rusqlite::Connection;
use std::{error::Error, sync::Arc};

const CMD: &str = "git -c color.ui=false status";

#[tokio::test]
async fn both_reuse_paths_require_commit_and_keep_the_original_correlation()
-> std::result::Result<(), Box<dyn Error>> {
    let data = tempfile::tempdir()?;
    let repo = tempfile::tempdir()?;
    let root = repo.path();
    let hub = Terminals::with_audit(Audit::open(data.path()));
    let id = "agent-1".parse::<SafeId>()?;
    let notify: Notify = Arc::new(|_| {});
    let mut run = Run::new(notify.clone(), root.into(), false, false);
    run.hook_open = true;
    run.task = Some(scope::TaskOwner {
        queue: Arc::new(Queue::open(root)?),
        attempt: lockbay_store::Attempt {
            task: "fixture-only".into(),
            agent: id.to_string(),
            number: 1,
        },
    });
    hub.state().runs.insert(id.to_string(), run);
    let hook = || hub.check(&id, CMD.into(), (root, root), notify.clone());
    let worker = || hub.state().worker_gate("agent-1", CMD, root);
    let pending = hook()?;
    let request = hub.pending().remove(0).request_id.parse()?;
    let approve = || {
        hub.decide(
            &request,
            Decision {
                approved: true,
                allow_task_similar: true,
            },
        )
    };
    let db = Connection::open(data.path().join("audit.db"))?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    assert!(matches!(approve(), Err(E::Conflict(_))));
    assert_eq!(hub.pending().len(), 1);
    assert!(hub.state().runs["agent-1"].allowed.is_empty());
    db.execute_batch("ROLLBACK")?;
    assert!(approve()?.allow_task_similar);
    assert!(pending.resolve().await.allowed);
    db.execute_batch("BEGIN IMMEDIATE")?;
    assert!(matches!(worker(), Err(E::Conflict(_))));
    assert!(matches!(hook(), Err(E::Conflict(_))));
    db.execute_batch("ROLLBACK")?;
    assert!(worker()?.is_none());
    assert!(hook()?.resolve().await.allowed);
    let records = db
        .prepare(
            "SELECT result || ':' || reason_code || ':' || reuse_scope FROM events ORDER BY 1",
        )?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(
        records,
        [
            "approved:decision:task",
            "pending:requested:none",
            "reused:hook:task",
            "reused:worker:task"
        ]
    );
    assert_eq!(
        db.query_row(
            "SELECT count(DISTINCT correlation_id) FROM events",
            [],
            |row| row.get::<_, i64>(0)
        )?,
        1
    );
    Ok(())
}
