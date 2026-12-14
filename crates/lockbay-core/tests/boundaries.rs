use lockbay_core::{Budget, Daily, Line, ManualText, RedactedSecret, TerminalLine};
use proptest::prelude::*;

proptest! {
    #[test]
    fn daily_is_the_first_strictly_future_utc_slot(
        hour in 0..24i64, minute in 0..60i64,
        now in prop_oneof![any::<i64>(), Just(i64::MIN), Just(i64::MAX), Just(-1i64), Just(0i64)]
    ) {
        let cron = Daily::parse(&format!("{minute} {hour} * * *"))
            .ok_or_else(|| TestCaseError::fail("valid UTC slot rejected"))?;
        let slot = hour * 3600 + minute * 60;
        let day = i128::from(now).div_euclid(86400);
        let candidate = day * 86400 + i128::from(slot);
        let next = if candidate > i128::from(now) { candidate } else { candidate + 86400 };
        prop_assert_eq!(cron.next(now), i64::try_from(next).ok());
        prop_assert_eq!(cron.next(slot), Some(slot + 86400));
        prop_assert_eq!(cron.next(slot - 1), Some(slot));
    }

    #[test]
    fn budget_stop_is_absorbing(
        tokens in prop_oneof![0..20u64, Just(u64::MAX)], rounds in 0..10u32, limit in 0..5u32,
        events in prop::collection::vec((prop_oneof![0..6u64, Just(u64::MAX)], any::<bool>()), 1..24)
    ) {
        let mut budget = Budget::new(tokens, rounds, limit);
        let mut spent = 0u128;
        let mut consecutive = 0;
        let mut stopped = tokens == 0 || rounds == 0 || limit == 0;
        prop_assert_eq!(budget.stopped(), stopped);
        for (index, (cost, failed)) in events.into_iter().enumerate() {
            spent += u128::from(cost);
            consecutive = if failed { consecutive + 1 } else { 0 };
            stopped |= spent >= u128::from(tokens) || index + 1 >= rounds as usize || consecutive >= limit;
            budget.record(cost, failed);
            prop_assert_eq!(budget.stopped(), stopped);
        }
    }

    #[test]
    fn manual_text_counts_trimmed_utf8_bytes(size in 1..=2048usize, padding in 0..5usize) {
        let text = "界".repeat(size / 3) + &"z".repeat(size % 3);
        let raw = format!("{}{}\u{feff}", " ".repeat(padding), text);
        let admitted = ManualText::admit("manual", &raw, size);
        prop_assert_eq!(admitted.as_ref().map(ManualText::text), Some(text.as_str()));
        prop_assert!(ManualText::admit("manual", &raw, size - 1).is_none());
        let too_long = text + &"z".repeat(2049 - size);
        prop_assert!(ManualText::admit("manual", &too_long, usize::MAX).is_none());
    }

    #[test]
    fn cursor_edit_survives_csi_and_crlf_fragmentation(
        prefix in "[a-z]{0,32}", tail in "[A-Z]{1,32}", split in 0..=3usize
    ) {
        let mut editor = TerminalLine::default();
        let (first, second) = "\x1b[D".split_at(split);
        for chunk in [&prefix[..], &tail, first, second, "界"] {
            prop_assert!(editor.feed(chunk).is_empty());
        }
        let mut expected = prefix + &tail;
        expected.insert(expected.len() - 1, '界');
        prop_assert!(matches!(&editor.feed("\r")[..], [Line::Text(line)] if line == &expected));
        prop_assert!(editor.feed("\n").is_empty());
    }

    #[test]
    fn synthetic_secrets_are_opaque_in_nested_formatting(suffix in "[a-z0-9]{1,40}") {
        let marker = format!("fixture-{suffix}");
        let wrapped = RedactedSecret::new(marker.clone());
        prop_assert_eq!(wrapped.expose(), &marker);
        prop_assert_eq!(format!("{wrapped}"), "[REDACTED]");
        prop_assert_eq!(format!("{:?}", Some(wrapped.clone())), "Some([REDACTED])");
        let pretty = format!("{:#?}", [wrapped]);
        prop_assert!(pretty.contains("[REDACTED]"));
        prop_assert!(!pretty.contains(&marker));
    }
}

#[test]
fn cursor_partition_shares_one_scalar_limit_and_recovers_after_rejection() {
    for size in [32767, 32768] {
        let mut editor = TerminalLine::default();
        let text = "界".repeat(size);
        assert!(editor.feed(&text).is_empty());
        let result = editor.feed("\x1b[Hq\r\nnext\n");
        assert_eq!(result.len(), 2);
        if size == 32767 {
            assert!(matches!(&result[0], Line::Text(line) if *line == format!("q{text}")));
        } else {
            assert!(matches!(result[0], Line::Reject));
        }
        assert!(matches!(&result[1], Line::Text(line) if line == "next"));
    }
}
