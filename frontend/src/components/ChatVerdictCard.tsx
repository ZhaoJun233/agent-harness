import type { ReviewVerdict } from "../types/agentOs";

export function VerdictViewCard({ verdict }: { readonly verdict: ReviewVerdict }) {
  const passed = verdict.status === "PASS";
  return (
    <div
      data-chat-verdict={verdict.status}
      className="my-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)]/70 px-3.5 py-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
          <span
            className={`rounded-full px-2 py-0.5 font-mono text-3xs font-semibold ${
              passed
                ? "bg-emerald-500/15 text-[var(--state-completed)]"
                : "bg-amber-500/15 text-[var(--state-warning)]"
            }`}
          >
            {verdict.status}
          </span>
          <span>独立审查结论</span>
        </span>
        {verdict.snapshot_commit && (
          <span className="font-mono text-3xs text-[var(--text-muted)]">
            {verdict.snapshot_commit.slice(0, 7)}
          </span>
        )}
      </div>
      <p className="mt-1.5 leading-relaxed text-[var(--text-secondary)]">{verdict.summary}</p>
      {verdict.findings.length > 0 && (
        <ul className="mt-2 space-y-1 border-t border-[var(--border-hairline)] pt-2">
          {verdict.findings.map((finding) => (
            <li
              key={`${verdict.verdict_id}:${finding.severity}:${finding.location ?? ""}:${finding.message}`}
              className="flex items-baseline gap-2 text-2xs text-[var(--text-secondary)]"
            >
              <span className="shrink-0 font-mono text-3xs uppercase text-[var(--state-warning)]">
                {finding.severity}
              </span>
              {finding.location && (
                <code className="shrink-0 font-mono text-3xs text-[var(--text-muted)]">
                  {finding.location}
                </code>
              )}
              <span className="min-w-0 flex-1">{finding.message}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
