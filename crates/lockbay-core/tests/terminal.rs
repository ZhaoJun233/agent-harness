use lockbay_core::{CommandRisk, Line, TerminalLine, review_command};
use proptest::prelude::*;

proptest! {
    #[test]
    fn printable_text_is_never_a_submission_until_enter(parts in prop::collection::vec("[A-Za-z0-9 ]{0,20}", 1..12)) {
        let mut editor = TerminalLine::default();
        for part in &parts { prop_assert!(editor.feed(part).is_empty()); }
        let lines = editor.feed("\r");
        prop_assert!(matches!(&lines[..], [Line::Text(text)] if text == &parts.concat()));
        prop_assert!(editor.feed("\n").is_empty());
    }
}

#[test]
fn split_cursor_edits_cancel_and_tainted_controls_do_not_submit_unchecked_text() {
    let mut editor = TerminalLine::default();
    assert!(editor.feed("echo ts\x1b[").is_empty());
    assert!(matches!(&editor.feed("De\x1b[Ft\r")[..], [Line::Text(s)] if s == "echo test"));
    for input in [
        "history\x1b[A\r",
        "\x1b[O\x1b[Iecho local735\r",
        "echo\targ\r",
        "echo\x1b]untrusted\x07\r",
        "half\x1b[\r",
    ] {
        assert!(matches!(&editor.feed(input)[..], [Line::Reject]));
    }
    assert!(
        matches!(&editor.feed("ignored\x03echo retained\r")[..], [Line::Cancel, Line::Text(s)] if s == "echo retained")
    );
    assert!(matches!(
        &editor.feed(&format!("{}\r", "a".repeat(32769)))[..],
        [Line::Reject]
    ));
}

#[test]
fn gated_commands_and_catastrophic_precedence() {
    assert!(matches!(
        review_command("cd .."),
        CommandRisk::Approval("shell_context", _)
    ));
    assert!(matches!(
        review_command("git status --short"),
        CommandRisk::Inspect(_)
    ));
    for command in [
        "git -c color.ui=false status",
        "git clean -nf",
        "sudo --version",
        "ssh -V",
    ] {
        assert!(matches!(
            review_command(command),
            CommandRisk::Approval(_, _)
        ));
    }
    assert!(matches!(
        review_command("git -c color.ui=false status; shutdown --help"),
        CommandRisk::Blocked
    ));
}
