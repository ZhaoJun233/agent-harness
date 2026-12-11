use lockbay_core::{ConfinedRelPath, PathError};
use proptest::prelude::*;

proptest! {
    #[test]
    fn canonical_paths_are_idempotent(parts in prop::collection::vec("d[a-z0-9_]{0,10}",0..12)) {
        let raw=parts.join("/./"); let path: ConfinedRelPath=raw.parse()?;
        prop_assert_eq!(path.as_str(),parts.join("/"));prop_assert_eq!(path.as_str().parse::<ConfinedRelPath>()?,path);
    }
    #[test]
    fn traversal_rejected_at_any_depth(prefix in "d[a-z]{1,12}", tail in "d[a-z]{1,12}", sep in prop::sample::select(vec!["/","\\"])) {
        let raw=format!("{prefix}{sep}..{sep}{tail}");prop_assert_eq!(raw.parse::<ConfinedRelPath>(),Err(PathError::Traversal));
    }
    #[test]
    fn sensitive_segments_propagate(prefix in "d[a-z]{1,12}", suffix in "d[a-z]{1,12}", sensitive in prop::sample::select(vec![".ENVrc",".eNv_suffix","foo.PeM","bar.KEY"])){
        let path=format!("{prefix}\\{sensitive}/{suffix}").parse::<ConfinedRelPath>()?;prop_assert!(path.is_sensitive());
    }
}

#[test]
fn platform_aliases_do_not_become_paths() {
    for raw in [
        "/root",
        "\\\\host\\share",
        "C:relative",
        "docs/target:stream",
        "dir/PRN.txt",
        "dir/CoM9.bin",
        "a/.harness/x",
        "a/.LockBay/x",
        ".git/x",
        "dir/file. ",
        "dir/CONIN$",
        "a\0b",
    ] {
        assert!(raw.parse::<ConfinedRelPath>().is_err(), "{raw:?}");
    }
}

#[test]
fn unicode_case_equivalent_key_suffix_is_redacted_in_every_segment() -> Result<(), PathError> {
    for name in [
        "archive.\u{212a}EY",
        "archive.\u{212a}EY/note",
        "x/archive.\u{212a}EY/y",
    ] {
        assert!(name.parse::<ConfinedRelPath>()?.is_sensitive());
    }
    Ok(())
}
