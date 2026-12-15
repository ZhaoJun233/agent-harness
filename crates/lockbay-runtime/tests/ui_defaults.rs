use lockbay_runtime::personal::{DefaultsPatch, Personal, UiDefaultsError};
use std::{collections::BTreeMap, error::Error, fs};
#[test]
fn defaults_fail_closed_for_large_or_invalid_disk_state() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let hub = Personal::open(dir.path())?;
    let path = dir.path().join("ui-defaults.toml");
    for raw in [
        "x".repeat(65537),
        "schema_version=2\nversion=3\n".into(),
        "secret='bad'\n".into(),
    ] {
        fs::write(&path, &raw)?;
        assert!(hub.ui_defaults().is_err());
        let patch: DefaultsPatch = serde_json::from_str(r#"{"version":0}"#)?;
        assert!(hub.patch_defaults(patch, &BTreeMap::new()).is_err());
        assert_eq!(fs::read_to_string(&path)?, raw);
    }
    fs::remove_file(&path)?;
    let patch: DefaultsPatch =
        serde_json::from_str(r#"{"version":0,"workspace_reference_dirs":{"unknown":[]}}"#)?;
    assert!(matches!(
        hub.patch_defaults(patch, &BTreeMap::new()),
        Err(UiDefaultsError::Invalid)
    ));
    assert!(!path.exists());
    Ok(())
}
