import { useState } from "react";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import type { TaskSpec, TaskStatus } from "../types/protocol";
import {
  type ClassifiedTaskSummary,
  classifyTaskSummary,
  TASK_STATUS_META,
} from "../types/statusMeta";
import { StatusDot } from "./StatusDot";

interface TaskCardProps {
  readonly task: TaskSpec;
  readonly busy: boolean;
  readonly agentAliases?: Readonly<Record<string, string>>;
  readonly focusedAgentId?: string;
  readonly onFocusAgent?: (agentId: string) => void;
  readonly onDelete: (taskId: string) => void;
  readonly onRetry: (task: TaskSpec) => void;
  readonly onInspect: (task: TaskSpec) => void;
}

const ACTIVE_STATUSES = new Set<TaskStatus>(["RUNNING", "WAITING_APPROVAL", "VERIFYING"]);

function TaskSummaryBlock({ summary }: { readonly summary: ClassifiedTaskSummary | null }) {
  const [warningExpanded, setWarningExpanded] = useState(false);
  if (!summary) return null;
  if (summary.kind === "stderr_warning") {
    return (
      <div className="mt-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-2xs text-[var(--state-warning)]">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-medium">包含非致命 stderr/鉴权日志警告</span>
          <button
            type="button"
            onClick={() => setWarningExpanded((prev) => !prev)}
            className="shrink-0 underline"
          >
            {warningExpanded ? "收起" : "展开"}
          </button>
        </div>
        {warningExpanded && (
          <p className="mt-1 break-all font-mono text-3xs text-[var(--text-secondary)]">
            {summary.text}
          </p>
        )}
      </div>
    );
  }
  return (
    <p className="mt-2 line-clamp-2 rounded bg-[var(--bg-elevated)] px-2 py-1 text-2xs text-[var(--text-secondary)]">
      {summary.text}
    </p>
  );
}

export function TaskCard({
  task,
  busy,
  agentAliases,
  focusedAgentId,
  onFocusAgent,
  onDelete,
  onRetry,
  onInspect,
}: TaskCardProps) {
  const badge = TASK_STATUS_META[task.status];
  const isActive = ACTIVE_STATUSES.has(task.status);
  const canInspect = Boolean(task.worktree_id || task.attempt_count > 0 || task.summary_result);
  const summary = classifyTaskSummary(task);
  const isLinkedFocus = Boolean(focusedAgentId && task.assigned_agent_id === focusedAgentId);
  const agentLabel = task.assigned_agent_id
    ? resolveAgentDisplayName(task.assigned_agent_id, agentAliases)
    : null;

  return (
    <div
      className={`rounded-xl border bg-[var(--bg-card)] p-2.5 transition ${
        isLinkedFocus
          ? "border-[var(--state-running)]"
          : "border-[var(--border-hairline)] hover:border-[var(--border-subtle)]"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="min-w-0 flex-1 line-clamp-2 break-words text-xs font-semibold text-[var(--text-primary)]">
          {task.title}
        </h3>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-3xs font-medium ${badge.badgeStyle}`}
        >
          <StatusDot tone={badge.tone} pulse={badge.pulse} sizeClass="h-1.5 w-1.5" />
          {badge.label}
        </span>
      </div>

      <p className="mt-1 line-clamp-2 text-2xs leading-relaxed text-[var(--text-secondary)]">
        {task.prompt}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-3xs text-[var(--text-muted)]">
        <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono">
          #{task.task_id.slice(0, 8)}
        </span>
        {task.assigned_agent_id && agentLabel && (
          <button
            type="button"
            title={task.assigned_agent_id}
            onClick={() => {
              if (task.assigned_agent_id) onFocusAgent?.(task.assigned_agent_id);
            }}
            className="rounded bg-sky-500/12 px-1.5 py-0.5 font-medium text-[var(--state-running)] hover:underline"
          >
            {agentLabel}
          </button>
        )}
        {task.attempt_count > 0 && (
          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 tabular-nums">
            第 {task.attempt_count} 次
          </span>
        )}
        {task.depends_on.length > 0 && (
          <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-[var(--state-warning)]">
            依赖 {task.depends_on.length} 项
          </span>
        )}
      </div>

      <TaskSummaryBlock summary={summary} />

      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {canInspect && (
          <button
            type="button"
            onClick={() => onInspect(task)}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-2xs text-[var(--text-primary)] hover:opacity-90"
          >
            {task.worktree_id ? "审查 Diff / 日志" : "查看日志"}
          </button>
        )}
        {task.status === "FAILED" && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onRetry(task)}
            className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-2xs text-[var(--state-warning)] hover:opacity-90 disabled:opacity-50"
          >
            改词重试
          </button>
        )}
        {!isActive && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onDelete(task.task_id)}
            className="rounded border border-rose-500/30 bg-[var(--cta-danger-bg)] px-2 py-0.5 text-2xs text-[var(--state-danger)] hover:opacity-90 disabled:opacity-50"
          >
            删除
          </button>
        )}
      </div>
    </div>
  );
}
