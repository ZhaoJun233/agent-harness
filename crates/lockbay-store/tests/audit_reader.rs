use lockbay_store::{
    audit::{Event, Outcome, record},
    audit_reader::{Filter, ReadError, read},
};
use rusqlite::Connection;
use std::{error::Error, fs, path::Path};

type TestResult = Result<(), Box<dyn Error>>;
const WEEK: i64 = 7 * 86_400_000;

fn fixture(path: &Path) -> Result<Connection, Box<dyn Error>> {
    fs::File::create_new(path)?;
    record(path, WEEK, None)?;
    Ok(Connection::open(path)?)
}

#[test]
fn read_window_is_open_at_cutoff_and_never_prunes_or_creates() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("audit.db");
    let now = WEEK * 2;
    assert!(matches!(read(dir.path(), now, Filter::default()), Ok(None)));
    assert!(!path.exists());
    let db = fixture(&path)?;
    for (idx, ms) in [now - WEEK, now - WEEK + 1, now, now + 1]
        .into_iter()
        .enumerate()
    {
        db.execute(
            "INSERT INTO events VALUES (?1,?2,?3,'stop','stopped','kill','none')",
            rusqlite::params![ms, (idx as u128).to_be_bytes(), [0_u8; 16]],
        )?;
    }
    drop(db);
    let bytes = fs::read(&path)?;
    let rows = read(dir.path(), now, Filter::default())
        .map_err(|e| format!("{e:?}"))?
        .ok_or("missing")?;
    assert_eq!(
        rows.iter().map(|e| e.utc_ms).collect::<Vec<_>>(),
        [now, now - WEEK + 1]
    );
    assert_eq!(bytes, fs::read(path)?);
    Ok(())
}

#[test]
fn rejects_invalid_values_and_extra_columns_even_at_version_one() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("audit.db");
    let db = fixture(&path)?;
    record(
        &path,
        WEEK,
        Some(Event {
            id: [1; 16],
            correlation: [2; 16],
            action: "stop",
            outcome: Outcome::Drain,
        }),
    )?;
    db.execute_batch(
        "PRAGMA ignore_check_constraints=ON; UPDATE events SET reason_code='invalid';",
    )?;
    assert!(matches!(
        read(dir.path(), WEEK, Filter::default()),
        Err(ReadError::Unavailable)
    ));
    db.execute_batch("DELETE FROM events; ALTER TABLE events ADD COLUMN extra TEXT;")?;
    assert!(matches!(
        read(dir.path(), WEEK, Filter::default()),
        Err(ReadError::Unavailable)
    ));
    Ok(())
}

#[test]
fn same_millisecond_pages_cover_every_id_once() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("audit.db");
    let db = fixture(&path)?;
    db.execute_batch("BEGIN;")?;
    for i in 0_u128..205 {
        db.execute(
            "INSERT INTO events VALUES (?1,?2,?3,'stop','stopped','kill','none')",
            rusqlite::params![WEEK, i.to_be_bytes(), [255_u8; 16]],
        )?;
    }
    db.execute_batch("COMMIT;")?;
    let mut before = None;
    let mut ids = Vec::new();
    for expected in [50, 50, 50, 50, 5, 0] {
        let f = Filter {
            before,
            correlation_id: Some([255; 16]),
            ..Default::default()
        };
        let page = read(dir.path(), WEEK, f)
            .map_err(|e| format!("{e:?}"))?
            .ok_or("missing")?;
        assert_eq!(page.len(), expected);
        before = page.last().map(|e| (e.utc_ms, e.event_id));
        ids.extend(page.into_iter().map(|e| u128::from_be_bytes(e.event_id)));
    }
    assert_eq!(ids, (0..205).rev().collect::<Vec<_>>());
    Ok(())
}
