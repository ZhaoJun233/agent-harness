use super::{SkillDocument, SkillScope};

pub(super) fn builtin_skills() -> Vec<SkillDocument> {
    vec![
        SkillDocument {
            id: "lockbay.kernel".into(),
            name: "Lockbay Kernel Control".into(),
            trigger_summary: "Fork Worker/Probe/Reviewer processes, ask parent, merge, or inspect skills/MCP via lockbay kernel CLI.".into(),
            scope: SkillScope::Builtin,
            body: concat!(
                "# Lockbay Kernel Control\n\n",
                "Use `lockbay kernel <subcommand>` with the injected `LOCKBAY_PROC_TOKEN`:\n",
                "- `fork` / `probe` / `review`: spawn isolated Worker, read-only Probe, or fresh-context Reviewer.\n",
                "- `await` / `ask` / `reply`: coordinate results or escalate ambiguity without guessing.\n",
                "- `verdict` / `merge` / `reap`: submit structured review verdicts and serialize merges.\n",
                "- `skill read <id>` / `mcp list` / `mcp call`: progressively read skills and reuse managed MCP tools.\n"
            )
            .into(),
        },
        SkillDocument {
            id: "lockbay.verify".into(),
            name: "Lockbay Verification Gate".into(),
            trigger_summary: "Run repository formatting, architecture budgets, lints, and offline test suites before reporting completion.".into(),
            scope: SkillScope::Builtin,
            body: concat!(
                "# Lockbay Verification Gate\n\n",
                "Run repository verification commands inside the active workspace or worktree:\n",
                "- Keep all builds offline when offline flags are set.\n",
                "- Report exact exit codes and failing diagnostics without suppressing errors.\n",
                "- Never bypass architecture, budget, or security checks.\n"
            )
            .into(),
        },
        SkillDocument {
            id: "lockbay.diff".into(),
            name: "Lockbay Diff & Merge Readiness".into(),
            trigger_summary: "Inspect worktree git diffs, verify clean status, and prepare frozen snapshot commits for sequential merge.".into(),
            scope: SkillScope::Builtin,
            body: concat!(
                "# Lockbay Diff & Merge Readiness\n\n",
                "Before requesting review or merge:\n",
                "- Check `git status --short` and `git diff --check` for trailing whitespace or conflict markers.\n",
                "- Ensure changes stay confined to the active worktree without mutating read-only reference directories.\n",
                "- Freeze a clean `snapshot_commit` so Reviewer and MergeArbiter inspect identical state.\n"
            )
            .into(),
        },
    ]
}
