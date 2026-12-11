use lockbay_store::RegistryDisk;
use std::{error::Error, fs};
use tempfile::tempdir;

#[test]
fn imports_legacy_lists_once_without_writing_them_and_locks_across_opens()
-> Result<(), Box<dyn Error>> {
    let temp = tempdir()?;
    let legacy = temp.path().join("legacy");
    let data = temp.path().join("new");
    fs::create_dir(&legacy)?;
    let open = r#"{"open_roots":["old"],"active_root":"old"}"#;
    fs::write(legacy.join("open_workspaces.json"), open)?;
    fs::write(legacy.join("recent_workspaces.json"), r#"["old"]"#)?;
    let disk = RegistryDisk::open(&data)?;
    assert!(RegistryDisk::open(&data).is_err());
    let mut imported = disk.load(Some(&legacy))?;
    assert_eq!(imported.open_roots, ["old"]);
    assert_eq!(imported.recent, ["old"]);
    imported.recent = vec!["new".into()];
    disk.save(&imported)?;
    drop(disk);
    let restarted = RegistryDisk::open(&data)?;
    assert_eq!(restarted.load(Some(&legacy))?.recent, ["new"]);
    assert_eq!(
        fs::read_to_string(legacy.join("open_workspaces.json"))?,
        open
    );
    assert_eq!(
        fs::read_to_string(legacy.join("recent_workspaces.json"))?,
        r#"["old"]"#
    );
    Ok(())
}
