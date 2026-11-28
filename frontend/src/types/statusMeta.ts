import type { AgentStatus, TaskSpec, TaskStatus } from "./protocol";

export type StatusTone = "idle" | "running" | "warning" | "verifying" | "completed" | "danger";

export interface StatusMetaEntry {
  readonly label: string;
  readonly tone: StatusTone;
  readonly pulse: boolean;
  readonly badgeStyle: string;
  readonly dotColorVar: string;
}

const BADGE_BASE: Record<StatusTone, { readonly style: string; readonly dotVar: string }> = {
  idle: {
    style:
      "border border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
    dotVar: "var(--text-muted)",
  },
  running: {
    style: "border border-sky-500/30 bg-sky-500/12 text-[var(--state-running)]",
    dotVar: "var(--state-running)",
  },
  warning: {
    style: "border border-amber-500/35 bg-amber-500/12 text-[var(--state-warning)]",
    dotVar: "var(--state-warning)",
  },
  verifying: {
    style: "border border-indigo-500/35 bg-indigo-500/12 text-[var(--state-verifying)]",
    dotVar: "var(--state-verifying)",
  },
  completed: {
    style: "border border-emerald-500/30 bg-emerald-500/12 text-[var(--state-completed)]",
    dotVar: "var(--state-completed)",
  },
  danger: {
    style: "border border-rose-500/35 bg-[var(--cta-danger-bg)] text-[var(--state-danger)]",
    dotVar: "var(--state-danger)",
  },
};

function makeMeta(label: string, tone: StatusTone, pulse: boolean): StatusMetaEntry {
  const visual = BADGE_BASE[tone];
  return {
    label,
    tone,
    pulse,
    badgeStyle: visual.style,
    dotColorVar: visual.dotVar,
  };
}

export const TASK_STATUS_META: Record<TaskStatus, StatusMetaEntry> = {
  PENDING: makeMeta("排队中", "idle", false),
  RUNNING: makeMeta("运行中", "running", true),
  WAITING_APPROVAL: makeMeta("待审批", "warning", true),
  VERIFYING: makeMeta("验收中", "verifying", true),
  COMPLETED: makeMeta("已完成", "completed", false),
  FAILED: makeMeta("失败", "danger", false),
};

export const AGENT_STATUS_META: Record<AgentStatus, StatusMetaEntry> = {
  IDLE: makeMeta("空闲", "idle", false),
  RUNNING: makeMeta("运行中", "running", true),
  WAITING_APPROVAL: makeMeta("待审批", "warning", true),
  VERIFYING: makeMeta("验收中", "verifying", true),
  STOPPED: makeMeta("已停止", "idle", false),
  FAILED: makeMeta("失败", "danger", false),
};

const STDERR_NOISE_RE = /\b(?:ERROR|WARN|stderr|401|Unauthorized)\b|failed to refresh/i;

export interface ClassifiedTaskSummary {
  readonly kind: "normal" | "stderr_warning";
  readonly text: string;
}

export function classifyTaskSummary(task: TaskSpec): ClassifiedTaskSummary | null {
  const raw = task.summary_result?.trim();
  if (!raw) return null;
  if (task.status === "COMPLETED" && STDERR_NOISE_RE.test(raw)) {
    return { kind: "stderr_warning", text: raw };
  }
  return { kind: "normal", text: raw };
}
