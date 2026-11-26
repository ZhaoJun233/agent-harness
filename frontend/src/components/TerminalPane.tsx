import { useAgentTerminal } from "../hooks/useAgentTerminal";
import type { AgentSlotState, AgentStatus } from "../types/protocol";

interface TerminalPaneProps {
  readonly slot: AgentSlotState;
  readonly busy: boolean;
  readonly canStart: boolean;
  readonly onStartManual: (agentId: string) => void;
  readonly onKill: (agentId: string) => void;
  readonly onInspect: (slot: AgentSlotState) => void;
}

const AGENT_STATUS_BADGE: Record<AgentStatus, { readonly cls: string; readonly label: string }> = {
  IDLE: { cls: "bg-slate-700/70 text-slate-300", label: "空闲" },
  RUNNING: { cls: "bg-sky-500/20 text-sky-300", label: "运行中" },
  WAITING_APPROVAL: { cls: "bg-amber-500/20 text-amber-300", label: "待审批" },
  VERIFYING: { cls: "bg-indigo-500/20 text-indigo-300", label: "验收中" },
  STOPPED: { cls: "bg-slate-800 text-slate-400", label: "已停止" },
  FAILED: { cls: "bg-rose-500/20 text-rose-300", label: "失败" },
};

const BUSY_STATUSES = new Set<AgentStatus>(["RUNNING", "WAITING_APPROVAL", "VERIFYING"]);

export function TerminalPane({
  slot,
  busy,
  canStart,
  onStartManual,
  onKill,
  onInspect,
}: TerminalPaneProps) {
  const { containerRef, wsStatus, clearTerminal } = useAgentTerminal(slot.agent_id, slot.pid);
  const badge = AGENT_STATUS_BADGE[slot.status];
  const isRunning = BUSY_STATUSES.has(slot.status);

  return (
    <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-slate-800 bg-slate-950">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/90 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono text-xs font-semibold text-slate-100">{slot.agent_id}</span>
          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}>
            {badge.label}
          </span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
            {slot.preset_id}
          </span>
          {slot.current_task_id && (
            <span className="truncate rounded bg-sky-950/70 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
              #{slot.current_task_id.slice(0, 8)}
            </span>
          )}
          {wsStatus !== "open" && <span className="text-[10px] text-amber-400">WS:{wsStatus}</span>}
        </div>

        <div className="flex items-center gap-1.5">
          {(slot.worktree_id || slot.current_task_id) && (
            <button
              type="button"
              onClick={() => onInspect(slot)}
              className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
            >
              Diff / 日志
            </button>
          )}
          <button
            type="button"
            onClick={clearTerminal}
            className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
          >
            清屏
          </button>
          {isRunning ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => onKill(slot.agent_id)}
              className="rounded bg-rose-600/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-500 disabled:opacity-50"
            >
              强杀
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || !canStart}
              onClick={() => onStartManual(slot.agent_id)}
              className="rounded bg-sky-600/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              启动终端
            </button>
          )}
        </div>
      </div>

      {slot.last_error && (
        <div className="border-b border-rose-500/30 bg-rose-950/40 px-3 py-1 text-[11px] text-rose-200">
          {slot.last_error}
        </div>
      )}

      <div className="min-h-0 flex-1 bg-slate-950 p-1.5">
        <div ref={containerRef} className="h-full w-full" />
      </div>
    </section>
  );
}
