import type { TaskSpec, TaskStatus } from "../types/protocol";

interface TaskCardProps {
  readonly task: TaskSpec;
  readonly busy: boolean;
  readonly onDelete: (taskId: string) => void;
  readonly onRetry: (task: TaskSpec) => void;
  readonly onInspect: (task: TaskSpec) => void;
}

const STATUS_STYLE: Record<TaskStatus, { readonly cls: string; readonly label: string }> = {
  PENDING: { cls: "bg-slate-700/70 text-slate-300", label: "排队中" },
  RUNNING: { cls: "bg-sky-500/20 text-sky-300", label: "执行中" },
  WAITING_APPROVAL: { cls: "bg-amber-500/20 text-amber-300", label: "待审批" },
  VERIFYING: { cls: "bg-indigo-500/20 text-indigo-300", label: "验收中" },
  COMPLETED: { cls: "bg-emerald-500/20 text-emerald-300", label: "已完成" },
  FAILED: { cls: "bg-rose-500/20 text-rose-300", label: "失败" },
};

const ACTIVE_STATUSES = new Set<TaskStatus>(["RUNNING", "WAITING_APPROVAL", "VERIFYING"]);

export function TaskCard({ task, busy, onDelete, onRetry, onInspect }: TaskCardProps) {
  const badge = STATUS_STYLE[task.status];
  const isActive = ACTIVE_STATUSES.has(task.status);
  const canInspect = Boolean(task.worktree_id || task.attempt_count > 0 || task.summary_result);

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-3 transition hover:border-slate-700">
      <div className="flex items-start justify-between gap-2">
        <h3 className="line-clamp-2 text-xs font-semibold text-slate-100">{task.title}</h3>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}>
          {badge.label}
        </span>
      </div>

      <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-slate-400">
        {task.prompt}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
        <span className="rounded bg-slate-950 px-1.5 py-0.5 font-mono">
          #{task.task_id.slice(0, 8)}
        </span>
        {task.assigned_agent_id && (
          <span className="rounded bg-sky-950/60 px-1.5 py-0.5 text-sky-300">
            {task.assigned_agent_id}
          </span>
        )}
        {task.attempt_count > 0 && (
          <span className="rounded bg-slate-800 px-1.5 py-0.5">第 {task.attempt_count} 次</span>
        )}
        {task.depends_on.length > 0 && (
          <span className="rounded bg-amber-950/40 px-1.5 py-0.5 text-amber-300">
            依赖 {task.depends_on.length} 项
          </span>
        )}
      </div>

      {task.summary_result && (
        <p className="mt-2 line-clamp-2 rounded bg-slate-950/80 px-2 py-1 text-[11px] text-slate-300">
          {task.summary_result}
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
        {canInspect && (
          <button
            type="button"
            onClick={() => onInspect(task)}
            className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
          >
            {task.worktree_id ? "审查 Diff / 日志" : "查看日志"}
          </button>
        )}
        {task.status === "FAILED" && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onRetry(task)}
            className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[11px] text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
          >
            改词重试
          </button>
        )}
        {!isActive && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onDelete(task.task_id)}
            className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
          >
            删除
          </button>
        )}
      </div>
    </div>
  );
}
