use lockbay_core::SafeId;
use proptest::prelude::*;

proptest! {
    #[test]
    fn wire_ids_roundtrip_without_normalizing_case(raw in "w[a-zA-Z0-9_-]{0,63}") {
        let parsed = raw.parse::<SafeId>()?;
        prop_assert_eq!(parsed.to_string(), raw);
    }

    #[test]
    fn separators_cannot_convert_two_ids_into_one(left in "[a-zA-Z0-9]{1,25}", right in "[a-zA-Z0-9]{1,25}", sep in prop::sample::select(vec!['/', '\\', ':', '.', ' '])) {
        let raw = format!("{left}{sep}{right}");
        prop_assert!(raw.parse::<SafeId>().is_err());
    }
}
