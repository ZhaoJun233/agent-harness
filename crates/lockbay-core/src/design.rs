fn is_lower_hex_12(s: &str) -> bool {
    s.len() == 12
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn design_path(path: &str) -> Option<&str> {
    path.strip_prefix(".lockbay/")
        .or_else(|| path.strip_prefix(".harness/"))
}

pub fn is_valid_design_note(path: &str) -> bool {
    design_path(path)
        .and_then(|rel| rel.strip_prefix("design-notes/dn-"))
        .and_then(|rest| rest.strip_suffix(".md"))
        .is_some_and(is_lower_hex_12)
}

pub fn is_valid_design_screenshot(path: &str) -> bool {
    design_path(path)
        .and_then(|rel| rel.strip_prefix("design-captures/cap-"))
        .and_then(|rest| rest.strip_suffix(".png"))
        .is_some_and(is_lower_hex_12)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_design_asset_patterns() {
        assert!(is_valid_design_note(
            ".lockbay/design-notes/dn-0123456789ab.md"
        ));
        assert!(is_valid_design_screenshot(
            ".lockbay/design-captures/cap-abcdef012345.png"
        ));
        assert!(!is_valid_design_note(
            ".lockbay/../design-notes/dn-0123456789ab.md"
        ));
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
