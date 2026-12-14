use lockbay_store::audit::{Event, Outcome, record};
use rusqlite::Connection;
use std::error::Error;

const WEEK: i64 = 604_800_000;

fn event(number: u8) -> Event<'static> {
    Event {
        id: [number; 16],
        correlation: [42; 16],
        action: "shell_context",
        outcome: Outcome::Requested,
    }
}

#[test]
fn audit_expiry_is_inclusive_to_the_millisecond_and_atomic() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    for number in 1..=3 {
        record(file.path(), number.into(), Some(event(number)))?;
    }
    let db = Connection::open(file.path())?;
    let rows = || -> rusqlite::Result<Vec<i64>> {
        db.prepare("SELECT utc_ms FROM events ORDER BY utc_ms")?
            .query_map([], |row| row.get(0))?
            .collect()
    };
    assert!(record(file.path(), WEEK + 2, Some(event(3))).is_err());
    assert_eq!(rows()?, [1, 2, 3]);
    record(file.path(), WEEK + 2, None)?;
    assert_eq!(rows()?, [3]);
    record(file.path(), WEEK + 3, Some(event(4)))?;
    assert_eq!(rows()?, [WEEK + 3]);
    Ok(())
}

#[test]
fn audit_rejects_free_text_and_busy_writes_then_recovers() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    record(file.path(), 10, None)?;
    let db = Connection::open(file.path())?;
    let mut invalid = event(1);
    invalid.action = "synthetic free text";
    assert!(record(file.path(), 10, Some(invalid)).is_err());
    db.execute_batch("BEGIN IMMEDIATE")?;
    assert!(record(file.path(), 11, Some(event(2))).is_err());
    db.execute_batch("ROLLBACK")?;
    record(file.path(), 12, Some(event(3)))?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM events", [], |row| row
            .get::<_, i64>(0))?,
        1
    );
    assert_eq!(
        db.query_row("SELECT utc_ms FROM events", [], |row| row.get::<_, i64>(0))?,
        12
    );
    Ok(())
}

#[test]
fn audit_waits_for_brief_shared_reader_snapshot() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    record(file.path(), 10, None)?;
    let reader =
        Connection::open_with_flags(file.path(), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    reader.execute_batch("BEGIN; SELECT count(*) FROM sqlite_schema;")?;
    let handle = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(40));
        reader.execute_batch("ROLLBACK")
    });
    record(file.path(), 20, Some(event(4)))?;
    handle.join().map_err(|_| "reader thread panicked")??;
    let db = Connection::open(file.path())?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM events", [], |row| row
            .get::<_, i64>(0))?,
        1
    );
    Ok(())
}
