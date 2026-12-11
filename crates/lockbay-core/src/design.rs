fn is_lower_hex_12(s: &str) -> bool {
    s.len() == 12
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates `.harness/design-notes/dn-<12 lowercase hex>.md`.
pub fn is_valid_design_note(path: &str) -> bool {
    path.strip_prefix(".harness/design-notes/dn-")
        .and_then(|rest| rest.strip_suffix(".md"))
        .is_some_and(is_lower_hex_12)
}

/// Validates `.harness/design-captures/cap-<12 lowercase hex>.png`.
pub fn is_valid_design_screenshot(path: &str) -> bool {
    path.strip_prefix(".harness/design-captures/cap-")
        .and_then(|rest| rest.strip_suffix(".png"))
        .is_some_and(is_lower_hex_12)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_design_asset_patterns() {
        assert!(is_valid_design_note(
            ".harness/design-notes/dn-0123456789ab.md"
        ));
        assert!(!is_valid_design_note(
            ".harness/design-notes/dn-0123456789AB.md"
        ));
        assert!(!is_valid_design_note("../design-notes/dn-0123456789ab.md"));
        assert!(is_valid_design_screenshot(
            ".harness/design-captures/cap-abcdef012345.png"
        ));
        assert!(!is_valid_design_screenshot(
            ".harness/design-captures/cap-abcdef01234.png"
        ));
    }
}
