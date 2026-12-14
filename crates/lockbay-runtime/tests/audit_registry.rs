use lockbay_runtime::{
    Change, Directory, Registry,
    manual::{Decision, Preset, Start, StartContext, Terminals},
};
use rusqlite::Connection;
use std::{
    error::Error,
    fs,
    path::Path,
    sync::{Arc, Barrier},
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const COMMAND: &str = "git -c fixture.audit=synthetic-only status";

fn active(registry: &mut Registry) -> Result<Terminals> {
    let id = registry
        .snapshot()
        .active_workspace_id
        .ok_or("missing workspace")?;
    Ok(registry.scope(id.parse()?)?.terminals())
}

fn decision(approved: bool) -> Decision {
    Decision {
        approved,
        allow_task_similar: true,
    }
}

fn count(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT count(*) FROM events", [], |row| row.get(0))
}

fn verify_rows(db: &Connection, since: i64) -> Result<Vec<Uuid>> {
    let mut statement = db.prepare("SELECT * FROM events ORDER BY event_id")?;
    assert_eq!(
        statement.column_names().collect::<Vec<_>>(),
        [
            "utc_ms",
            "event_id",
            "correlation_id",
            "action",
            "result",
            "reason_code",
            "reuse_scope"
        ]
    );
    let mut rows = statement.query([])?;
    let mut ids = Vec::new();
    let mut groups = std::collections::HashMap::new();
    while let Some(row) = rows.next()? {
        let time: i64 = row.get(0)?;
        assert!((since..=chrono::Utc::now().timestamp_millis()).contains(&time));
        let event = Uuid::from_bytes(row.get(1)?);
        let correlation = Uuid::from_bytes(row.get(2)?);
        assert_eq!(event.get_version_num(), 4);
        assert_eq!(correlation.get_version_num(), 4);
        assert_ne!(event, correlation);
        ids.push(event);
        assert_eq!(row.get::<_, String>(3)?, "git_config_override");
        let result: String = row.get(4)?;
        assert_eq!(
            row.get::<_, String>(5)?,
            if result == "pending" {
                "requested"
            } else {
                "decision"
            }
        );
        assert_eq!(row.get::<_, String>(6)?, "none");
        groups
            .entry(correlation)
            .or_insert_with(Vec::new)
            .push(result);
    }
    assert_eq!(groups.len(), 2);
    for group in groups.values_mut() {
        group.sort();
        assert_eq!(*group, ["approved", "pending"]);
    }
    Ok(ids)
}

#[tokio::test]
async fn concurrent_mounts_persist_only_the_contract_and_prune_on_restart() -> Result<()> {
    let data = tempfile::tempdir()?;
    let roots = [tempfile::tempdir()?, tempfile::tempdir()?];
    let start = || {
        Registry::start(
            roots[0].path(),
            Directory {
                data: data.path(),
                legacy: None,
            },
        )
    };
    let mut registry = start()?;
    let before = chrono::Utc::now().timestamp_millis();
    let first = active(&mut registry)?;
    registry.change(Change::Open(roots[1].path().into()))?;
    let second = active(&mut registry)?;
    let barrier = Arc::new(Barrier::new(2));
    let mut threads = Vec::new();
    let mut tickets = Vec::new();
    for (hub, root) in [first, second].into_iter().zip(&roots) {
        let location = (root.path(), root.path());
        tickets.push(hub.check(
            &"agent-1".parse()?,
            COMMAND.into(),
            location,
            Arc::new(|_| {}),
        )?);
        let request = hub.pending().remove(0).request_id.parse()?;
        let ready = barrier.clone();
        threads.push(std::thread::spawn(move || {
            ready.wait();
            hub.decide(&request, decision(true))
        }));
    }
    for thread in threads {
        assert_eq!(
            thread.join().map_err(|_| "worker panicked")??.approved,
            Some(true)
        );
    }
    for ticket in tickets {
        assert!(ticket.resolve().await.allowed);
    }
    drop(registry);
    let path = data.path().join("audit.db");
    let db = Connection::open(&path)?;
    let ids = verify_rows(&db, before)?;
    db.execute(
        "INSERT INTO events VALUES(0,randomblob(16),randomblob(16),'stop','stopped','kill','none')",
        [],
    )?;
    assert_eq!(count(&db)?, 5);
    drop(db);
    let mut restarted = start()?;
    let db = Connection::open(&path)?;
    assert_eq!(verify_rows(&db, before)?, ids);
    assert!(active(&mut restarted)?.pending().is_empty());
    let bytes = fs::read(&path)?;
    for marker in [
        "synthetic-only",
        "agent-1",
        &roots[0].path().to_string_lossy(),
    ] {
        assert!(
            !bytes
                .windows(marker.len())
                .any(|window| window == marker.as_bytes())
        );
    }
    assert!(!data.path().join("memory.db").exists());
    Ok(())
}

fn launch(hub: &Terminals, root: &Path) -> Result<()> {
    let request = Start {
        preset_id: Preset::Custom,
        custom_cmd: Some(COMMAND.into()),
        use_worktree: false,
        verify_cmd: None,
    };
    let ctx = StartContext {
        root: root.into(),
        workspace_id: "synthetic-only".into(),
        api_port: 0,
        notify: Arc::new(|_| {}),
    };
    assert_eq!(
        hub.start(&"agent-1".parse()?, request, ctx)?.status,
        "WAITING_APPROVAL"
    );
    Ok(())
}

#[tokio::test]
async fn locked_audit_does_not_prevent_denial_or_stop() -> Result<()> {
    let data = tempfile::tempdir()?;
    let repo = tempfile::tempdir()?;
    let root = repo.path();
    let mut registry = Registry::start(
        root,
        Directory {
            data: data.path(),
            legacy: None,
        },
    )?;
    let hub = active(&mut registry)?;
    let db = Connection::open(data.path().join("audit.db"))?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    let agent = "agent-1".parse()?;
    let ticket = hub.check(&agent, COMMAND.into(), (root, root), Arc::new(|_| {}))?;
    let request = hub.pending().remove(0).request_id.parse()?;
    assert!(hub.decide(&request, decision(true)).is_err());
    assert_eq!(hub.decide(&request, decision(false))?.approved, Some(false));
    assert!(!ticket.resolve().await.allowed);
    launch(&hub, root)?;
    assert!(hub.kill(&agent, Arc::new(|_| {}))?.killed);
    assert_eq!(hub.counts(), (0, 0));
    db.execute_batch("ROLLBACK")?;
    assert_eq!(count(&db)?, 0);
    launch(&hub, root)?;
    hub.close();
    assert_eq!(hub.counts(), (0, 0));
    assert_eq!(count(&db)?, 3);
    assert_eq!(
        db.query_row(
            "SELECT reason_code FROM events WHERE action='stop'",
            [],
            |row| row.get::<_, String>(0)
        )?,
        "drain"
    );
    Ok(())
}
