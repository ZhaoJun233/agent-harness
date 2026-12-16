import { useEffect, useRef, useState } from "react";
import { formatAgentWithId } from "../hooks/useAgentAliases";
import type { ApprovalRequest } from "../types/protocol";

interface ApprovalModalProps {
  readonly queue: readonly ApprovalRequest[];
  readonly busy: boolean;
  readonly needsContext?: boolean;
  readonly onShowContext?: () => void;
  readonly agentAliases?: Readonly<Record<string, string>>;
  readonly onResolve: (
    requestId: string,
    approved: boolean,
    allowTaskSimilar: boolean,
  ) => Promise<void>;
}

export function ApprovalModal({
  queue,
  busy,
  agentAliases,
  onResolve,
  needsContext,
  onShowContext,
}: ApprovalModalProps) {
  const current = queue[0];
  const [similarChoice, setSimilarChoice] = useState<{
    readonly requestId: string;
    readonly allow: boolean;
  } | null>(null);
  const resolveLockRef = useRef(false);
  const currentReqId = current?.request_id ?? null;

  useEffect(() => {
    if (!busy || currentReqId === null) resolveLockRef.current = false;
  }, [busy, currentReqId]);

  if (!current) return null;

  const triggerResolve = (approved: boolean, allowSimilar: boolean): void => {
    if (busy || resolveLockRef.current) return;
    resolveLockRef.current = true;
    void onResolve(current.request_id, approved, allowSimilar).finally(() => {
      resolveLockRef.current = false;
    });
  };

  const canAllowSimilar = current.task_id !== null;
  const allowSimilar = similarChoice?.requestId === current.request_id && similarChoice.allow;
  const effectiveSimilar = canAllowSimilar && allowSimilar;

  return (
    <div
      data-security-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-xs"
      style={{ backgroundColor: "var(--overlay-scrim)" }}
    >
      <div className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-2xl border border-amber-500/45 bg-[var(--bg-card)] p-5 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2">
          <span className="rounded bg-amber-500/15 px-2 py-0.5 text-xs font-semibold text-[var(--state-warning)]">
            高风险操作审批（待审 {queue.length} 项）
          </span>
          <span className="truncate font-mono text-xs text-[var(--text-secondary)]">
            {formatAgentWithId(current.agent_id, agentAliases)}
          </span>
        </div>

        <div className="mt-3 min-h-0 flex-1 overflow-y-auto pr-0.5">
          <p className="text-sm font-medium text-[var(--text-primary)]">{current.reason}</p>

          <div className="mt-3 space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3 text-xs">
            <div className="flex justify-between text-[var(--text-secondary)]">
              <span>动作类型：{current.action_type}</span>
              <span>
                上下文：{current.task_id ? `任务 #${current.task_id.slice(0, 8)}` : "手动自由终端"}
              </span>
            </div>
            <div className="break-all font-mono text-2xs text-[var(--text-muted)]">
              目录：{current.cwd}
            </div>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--bg-elevated)] p-2.5 font-mono text-xs text-[var(--state-warning)]">
              {current.command}
            </pre>
          </div>
        </div>

        <label
          className={`mt-4 flex shrink-0 items-center gap-2 text-xs ${
            canAllowSimilar
              ? "cursor-pointer text-[var(--text-primary)]"
              : "cursor-not-allowed text-[var(--text-muted)]"
          }`}
        >
          <input
            type="checkbox"
            disabled={!canAllowSimilar || busy}
            checked={effectiveSimilar}
            onChange={(e) =>
              setSimilarChoice({ requestId: current.request_id, allow: e.target.checked })
            }
            className="accent-amber-500"
          />
          <span>
            {canAllowSimilar ? "本任务后续同类操作自动放行" : "手动自由终端不支持任务级免问授权"}
          </span>
        </label>

        <div className="mt-5 flex shrink-0 justify-end gap-2.5">
          {needsContext && (
            <button
              type="button"
              disabled={!onShowContext}
              onClick={onShowContext}
              className="mr-auto text-xs text-[var(--text-secondary)] disabled:opacity-50"
            >
              {onShowContext ? "查看审批终端" : "等待审批终端就绪"}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => triggerResolve(false, false)}
            className="rounded-lg border border-rose-500/40 bg-[var(--cta-danger-bg)] px-4 py-1.5 text-xs font-medium text-[var(--state-danger)] hover:opacity-90 disabled:opacity-50"
          >
            拒绝执行
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => triggerResolve(true, effectiveSimilar)}
            className="rounded-lg bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
          >
            批准放行
          </button>
        </div>
      </div>
    </div>
  );
}
