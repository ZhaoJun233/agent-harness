use lockbay_runtime::{Change, Directory, Registry, RegistryError};
use lockbay_store::WorkspaceLease;
use std::{error::Error, fs};
use tempfile::tempdir;

#[test]
fn skips_unmountable_saved_secondary_workspace_on_startup() -> Result<(), Box<dyn Error>> {
    let temp = tempdir()?;
    let data = temp.path().join("data");
    let primary = temp.path().join("primary");
    let secondary = temp.path().join("secondary");
    fs::create_dir_all(&primary)?;
    fs::create_dir_all(&secondary)?;

    // 先正常挂载两个工作区，将两者写入 open_workspaces.json。
    let mut initial = Registry::start(
        &primary,
        Directory {
            data: &data,
            legacy: None,
        },
    )?;
    let primary_id = initial
        .snapshot()
        .active_workspace_id
        .ok_or("primary workspace must be active")?;
    initial.change(Change::Open(secondary.clone()))?;
    drop(initial);

    // 模拟另一实例持有次要历史工作区租约，使其在启动恢复时挂载失败。
    let _busy_secondary = WorkspaceLease::acquire(&secondary)?;
    let recovered = Registry::start(
        &primary,
        Directory {
            data: &data,
            legacy: None,
        },
    )?;
    let snapshot = recovered.snapshot();
    assert_eq!(snapshot.workspaces.len(), 1);
    assert_eq!(
        snapshot.active_workspace_id.as_deref(),
        Some(primary_id.as_str())
    );
    assert_eq!(snapshot.workspaces[0].meta.workspace_id, primary_id);
    Ok(())
}

#[test]
fn fails_startup_when_initial_workspace_is_locked() -> Result<(), Box<dyn Error>> {
    let temp = tempdir()?;
    let data = temp.path().join("data");
    let primary = temp.path().join("primary");
    fs::create_dir_all(&primary)?;

    let _busy_primary = WorkspaceLease::acquire(&primary)?;
    let err = Registry::start(
        &primary,
        Directory {
            data: &data,
            legacy: None,
        },
    )
    .err()
    .ok_or("locked initial workspace must fail startup")?;
    assert!(matches!(err, RegistryError::Busy(_)));
    Ok(())
}

#[test]
fn busy_saved_workspace_is_retained_and_restored_after_release() -> Result<(), Box<dyn Error>> {
    let temp = tempdir()?;
    let data = temp.path().join("data");
    let primary = temp.path().join("primary");
    let secondary = temp.path().join("secondary");
    fs::create_dir_all(&primary)?;
    fs::create_dir_all(&secondary)?;
    {
        let mut initial = Registry::start(
            &primary,
            Directory {
                data: &data,
                legacy: None,
            },
        )?;
        initial.change(Change::Open(secondary.clone()))?;
    }
    let lease = WorkspaceLease::acquire(&secondary)?;
    {
        let busy = Registry::start_default(Directory {
            data: &data,
            legacy: None,
        })?;
        assert_eq!(
            busy.snapshot().workspaces.len(),
            1,
            "busy secondary skipped"
        );
    }
    drop(lease);
    let restored = Registry::start_default(Directory {
        data: &data,
        legacy: None,
    })?;
    let snapshot = restored.snapshot();
    assert_eq!(
        snapshot.workspaces.len(),
        2,
        "temporarily busy workspace must be retried on next startup"
    );
    Ok(())
}

#[test]
fn relative_and_corrupt_saved_registry_records_are_isolated() -> Result<(), Box<dyn Error>> {
    let temp = tempdir()?;
    let data = temp.path().join("data");
    fs::create_dir_all(&data)?;
    let conn = rusqlite::Connection::open(data.join("registry.db"))?;
    conn.execute_batch(
        "CREATE TABLE registry (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);",
    )?;
    conn.execute(
        "INSERT INTO registry(id,state) VALUES(1,?1)",
        ["{corrupt json"],
    )?;
    drop(conn);
    let empty = Registry::start_default(Directory {
        data: &data,
        legacy: None,
    })?;
    assert!(
        empty.snapshot().workspaces.is_empty(),
        "corrupt record falls back to empty"
    );
    drop(empty);

    let conn = rusqlite::Connection::open(data.join("registry.db"))?;
    conn.execute(
        "UPDATE registry SET state=?1 WHERE id=1",
        [r#"{"open_roots":["."],"active_root":".","recent":["."]}"#],
    )?;
    drop(conn);
    let relative = Registry::start_default(Directory {
        data: &data,
        legacy: None,
    })?;
    assert!(
        relative.snapshot().workspaces.is_empty(),
        "relative historical workspace must never lock process cwd"
    );
    Ok(())
}
