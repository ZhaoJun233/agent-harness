#![cfg(windows)]

use lockbay_core::content_etag;
use lockbay_runtime::{
    ArtifactError,
    files::{Edit, Files},
};
use std::{
    error::Error,
    fs,
    os::windows::fs::OpenOptionsExt,
    path::Path,
    thread,
    time::{Duration, Instant},
};
use tempfile::tempdir;

type Test = Result<(), Box<dyn Error>>;
fn has_temp(p: &Path) -> bool {
    p.read_dir().into_iter().flatten().flatten().any(|e| {
        e.file_name()
            .to_string_lossy()
            .starts_with(".lockbay-edit-")
    })
}
fn edit() -> Edit {
    Edit {
        content: "new".into(),
        force_overwrite: false,
        expected_etag: Some(content_etag(b"old")),
    }
}

#[test]
fn win32_lock_exhaustion_is_a_conflict_and_leaves_no_temporary_file() -> Test {
    let dir = tempdir()?;
    let target = dir.path().join("note");
    fs::write(&target, "old")?;
    let guard = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&target)?;
    let files = Files::open(dir.path(), None)?;
    let result = files.write(&"note".parse()?, &edit());
    assert!(
        matches!(result,Err(ArtifactError::Conflict(ref msg)) if msg.contains("temporarily locked"))
    );
    drop(guard);
    assert_eq!(fs::read(target)?, b"old");
    assert!(!has_temp(dir.path()));
    Ok(())
}

#[test]
fn retry_revalidates_disk_bytes_and_can_complete_after_handle_release() -> Test {
    for external_edit in [false, true] {
        let dir = tempdir()?;
        let root = dir.path().to_owned();
        let target = root.join("note");
        fs::write(&target, "old")?;
        let guard = fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&target)?;
        let watch = root.clone();
        let changed = target.clone();
        let releaser = thread::spawn(move || -> std::io::Result<()> {
            let start = Instant::now();
            while !has_temp(&watch) && start.elapsed() < Duration::from_secs(5) {
                thread::sleep(Duration::from_millis(1));
            }
            thread::sleep(Duration::from_millis(30));
            if external_edit {
                fs::write(changed, "external")?;
            }
            drop(guard);
            Ok(())
        });
        let result = Files::open(&root, None)?.write(&"note".parse()?, &edit());
        releaser.join().map_err(|_| "writer thread panicked")??;
        if external_edit {
            assert!(
                matches!(result,Err(ArtifactError::Conflict(ref s)) if s.contains("modified on disk"))
            );
            assert_eq!(fs::read(target)?, b"external");
        } else {
            assert_eq!(result?.etag, content_etag(b"new"));
            assert_eq!(fs::read(target)?, b"new");
        }
        assert!(!has_temp(&root));
    }
    Ok(())
}
