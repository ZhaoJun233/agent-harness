import { useState } from "react";
import type { ApprovalRequest } from "../types/protocol";

interface ApprovalModalProps {
  readonly queue: readonly ApprovalRequest[];
  readonly busy: boolean;
  readonly onResolve: (
    requestId: string,
    approved: boolean,
    allowTaskSimilar: boolean,
  ) => Promise<void>;
}

export function ApprovalModal({ queue, busy, onResolve }: ApprovalModalProps) {
  const current = queue[0];
  const [similarChoice, setSimilarChoice] = useState<{
    readonly requestId: string;
    readonly allow: boolean;
  } | null>(null);

  if (!current) return null;

  const canAllowSimilar = current.task_id !== null;
  const allowSimilar = similarChoice?.requestId === current.request_id && similarChoice.allow;
  const effectiveSimilar = canAllowSimilar && allowSimilar;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div className="w-full max-w-xl rounded-2xl border border-amber-500/40 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-center justify-between">
          <span className="rounded bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-300">
            高风险操作审批（待审 {queue.length} 项）
          </span>
          <span className="font-mono text-xs text-slate-400">{current.agent_id}</span>
        </div>

        <p className="mt-3 text-sm font-medium text-slate-100">{current.reason}</p>

        <div className="mt-3 space-y-2 rounded-xl border border-slate-800 bg-slate-950 p-3 text-xs">
          <div className="flex justify-between text-slate-400">
            <span>动作类型：{current.action_type}</span>
            <span>
              上下文：{current.task_id ? `任务 #${current.task_id.slice(0, 8)}` : "手动自由终端"}
            </span>
          </div>
          <div className="break-all font-mono text-[11px] text-slate-400">目录：{current.cwd}</div>
          <pre className="overflow-x-auto rounded-lg bg-slate-900 p-2.5 font-mono text-xs text-amber-200">
            {current.command}
          </pre>
        </div>

        <label
          className={`mt-4 flex items-center gap-2 text-xs ${
            canAllowSimilar ? "cursor-pointer text-slate-200" : "cursor-not-allowed text-slate-500"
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

        <div className="mt-5 flex justify-end gap-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void onResolve(current.request_id, false, false)}
            className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-4 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
          >
            拒绝执行
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onResolve(current.request_id, true, effectiveSimilar)}
            className="rounded-lg bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
          >
            批准放行
          </button>
        </div>
      </div>
    </div>
  );
}
