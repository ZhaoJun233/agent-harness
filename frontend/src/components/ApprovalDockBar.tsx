import { useEffect, useState } from "react";
import { isImeComposingKeyEvent } from "../hooks/useKeymap";
import type { ProcessAsk } from "../types/agentOs";
import type { ApprovalRequest } from "../types/protocol";
import { ChevronIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

export interface ApprovalDockBarProps {
  readonly approvals: readonly ApprovalRequest[];
  readonly asks: readonly ProcessAsk[];
  readonly busy: boolean;
  readonly onResolveApproval: (
    requestId: string,
    approved: boolean,
    allowSimilar: boolean,
  ) => Promise<unknown>;
  readonly onReplyAsk: (askId: string, answer: string) => Promise<unknown>;
  readonly onViewInCli?: (targetId: string) => void;
}

function useElapsedSeconds(iso: string | undefined): number {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    if (!iso) return;
    const startMs = Date.parse(iso);
    if (!Number.isFinite(startMs)) return;
    const sync = (): void => setSecs(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    sync();
    const timer = window.setInterval(sync, 1000);
    return () => window.clearInterval(timer);
  }, [iso]);
  return secs;
}

function CommandApprovalDock(props: {
  readonly item: ApprovalRequest;
  readonly queueTotal: number;
  readonly busy: boolean;
  readonly onResolve: ApprovalDockBarProps["onResolveApproval"];
  readonly onViewInCli?: (agentId: string) => void;
}) {
  const { item, busy } = props;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const elapsed = useElapsedSeconds(item.created_at);

  return (
    <div
      data-approval-dock="command"
      className="mb-2 min-h-16 rounded-xl border border-amber-500/35 bg-[var(--bg-card)] px-3 py-2 text-xs shadow-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <StatusDot tone="warning" pulse sizeClass="h-1.5 w-1.5" label="待审批" />
          <code className="min-w-0 truncate font-mono text-2xs font-medium text-[var(--text-primary)]">
            {item.command}
          </code>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-3xs text-[var(--text-muted)]">
          <span className="font-mono tabular-nums">{elapsed}s</span>
          {props.queueTotal > 1 && (
            <span className="rounded-full bg-amber-500/15 px-1.5 py-0 font-mono text-[var(--state-warning)]">
              +{props.queueTotal - 1}
            </span>
          )}
          <button
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
            className="inline-flex items-center gap-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            详情
            <ChevronIcon
              className={`h-3 w-3 transition-transform ${detailsOpen ? "rotate-90" : ""}`}
            />
          </button>
        </div>
      </div>

      {detailsOpen && (
        <div
          data-approval-dock-details="true"
          className="mt-1.5 rounded-lg bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-3xs text-[var(--text-secondary)]"
        >
          <div>进程：{item.agent_id}</div>
          <div className="truncate">目录：{item.cwd}</div>
          {item.reason && <div>原因：{item.reason}</div>}
        </div>
      )}

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-approval-dock-primary="true"
            disabled={busy}
            onClick={() => void props.onResolve(item.request_id, true, false)}
            className="rounded-md bg-[var(--cta-primary-bg)] px-2.5 py-0.5 text-2xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-45"
          >
            允许 ↵
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void props.onResolve(item.request_id, true, true)}
            className="rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            本任务同类免审
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void props.onResolve(item.request_id, false, false)}
            className="rounded-md px-2 py-0.5 text-2xs text-[var(--state-danger)] hover:bg-[var(--cta-danger-bg)] disabled:opacity-45"
          >
            拒绝
          </button>
        </div>
        {props.onViewInCli && (
          <button
            type="button"
            onClick={() => props.onViewInCli?.(item.agent_id)}
            className="text-3xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            在 CLI 中查看 ↗
          </button>
        )}
      </div>
    </div>
  );
}

function ProcessAskDock(props: {
  readonly ask: ProcessAsk;
  readonly queueTotal: number;
  readonly busy: boolean;
  readonly onReply: (askId: string, answer: string) => Promise<unknown>;
  readonly onViewInCli?: (procId: string) => void;
}) {
  const { ask, busy } = props;
  const [answer, setAnswer] = useState("");
  const elapsed = useElapsedSeconds(ask.created_at);

  const submitAnswer = async (): Promise<void> => {
    const trimmed = answer.trim();
    if (!trimmed || busy) return;
    setAnswer("");
    await props.onReply(ask.ask_id, trimmed);
  };

  return (
    <div
      data-approval-dock="ask"
      className="mb-2 min-h-16 rounded-xl border border-sky-500/35 bg-[var(--bg-card)] px-3 py-2 text-xs shadow-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <StatusDot tone="running" pulse sizeClass="h-1.5 w-1.5" label="等待答复" />
          <span className="shrink-0 font-mono text-3xs text-[var(--text-muted)]">
            {ask.from_process_id}
          </span>
          <span className="min-w-0 truncate text-2xs font-medium text-[var(--text-primary)]">
            {ask.question}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-3xs text-[var(--text-muted)]">
          <span className="font-mono tabular-nums">{elapsed}s</span>
          {props.queueTotal > 1 && <span>+{props.queueTotal - 1}</span>}
          {props.onViewInCli && (
            <button
              type="button"
              onClick={() => props.onViewInCli?.(ask.from_process_id)}
              className="hover:text-[var(--text-primary)]"
            >
              在 CLI 中查看 ↗
            </button>
          )}
        </div>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <input
          type="text"
          data-approval-dock-primary="true"
          aria-label="回复子进程提问"
          placeholder="输入答复以恢复该子进程执行..."
          value={answer}
          disabled={busy}
          onChange={(e) => setAnswer(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeComposingKeyEvent(e)) {
              e.preventDefault();
              void submitAnswer();
            }
          }}
          className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-2xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
        <button
          type="button"
          disabled={!answer.trim() || busy}
          onClick={() => void submitAnswer()}
          className="rounded-md bg-[var(--cta-primary-bg)] px-2.5 py-1 text-2xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-45"
        >
          回复 ↵
        </button>
      </div>
    </div>
  );
}

export function ApprovalDockBar(props: ApprovalDockBarProps) {
  const total = props.approvals.length + props.asks.length;
  const firstApproval = props.approvals[0];
  if (firstApproval) {
    return (
      <CommandApprovalDock
        item={firstApproval}
        queueTotal={total}
        busy={props.busy}
        onResolve={props.onResolveApproval}
        onViewInCli={props.onViewInCli}
      />
    );
  }
  const firstAsk = props.asks[0];
  if (!firstAsk) return null;
  return (
    <ProcessAskDock
      ask={firstAsk}
      queueTotal={total}
      busy={props.busy}
      onReply={props.onReplyAsk}
      onViewInCli={props.onViewInCli}
    />
  );
}
