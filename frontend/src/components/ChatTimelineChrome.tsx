import type { AgentOsGoal } from "../types/agentOs";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { formatReasoningEffort } from "./ComposerModelControls";
import { LockbayIcon } from "./LockbayIcon";

export function EmptyOnboardingState(props: {
  readonly resolvedTheme: "dark" | "light";
  readonly workspaceName: string | null;
}) {
  return (
    <div
      data-chat-empty-state="true"
      className="flex flex-col items-center justify-center py-20 text-center"
    >
      <LockbayIcon size={44} resolvedTheme={props.resolvedTheme} />
      <h1 className="mt-4 text-base font-medium text-[var(--text-primary)]">
        {props.workspaceName ? "描述目标，开始一次多进程会话" : "请先打开一个本地工作区"}
      </h1>
      <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">
        Root 进程将在隔离工作树中自动规划、并行派生只读 Probe / 读写 Worker 与独立 Reviewer。
      </p>
    </div>
  );
}

export function GoalHeaderStrip(props: {
  readonly goal: AgentOsGoal;
  readonly rootPresetId?: string;
  readonly processCount: number;
  readonly onCancelGoal?: () => Promise<unknown>;
  readonly onOpenInspector?: () => void;
}) {
  const { goal, rootPresetId, processCount } = props;
  const active = goal.state === "ACTIVE" || goal.state === "REVIEWING";
  return (
    <div
      data-chat-goal-header="true"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-2"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AgentBrandIcon presetId={rootPresetId} modelName={goal.model_name} size={15} />
        <h2 className="truncate text-xs font-semibold text-[var(--text-primary)]">{goal.title}</h2>
        <span className="shrink-0 rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-3xs text-[var(--text-secondary)]">
          {goal.state}
        </span>
        {goal.source_goal_id && (
          <span
            data-linked-source-goal={goal.source_goal_id}
            className="hidden shrink-0 rounded-full bg-sky-500/12 px-2 py-0.5 font-mono text-3xs text-[var(--state-running)] sm:inline"
          >
            续接自 {goal.source_goal_id.slice(0, 12)}
          </span>
        )}
        {goal.model_name && (
          <span className="hidden shrink-0 text-3xs text-[var(--text-muted)] sm:inline">
            {goal.model_name} · {formatReasoningEffort(goal.reasoning_effort)}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {processCount > 0 && (
          <span className="font-mono text-3xs text-[var(--text-muted)] tabular-nums">
            进程 {processCount}
          </span>
        )}
        {props.onOpenInspector && (
          <button
            type="button"
            onClick={props.onOpenInspector}
            className="ui-transition rounded-md px-2 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            检视 ↗
          </button>
        )}
        {active && props.onCancelGoal && (
          <button
            type="button"
            onClick={() => void props.onCancelGoal?.()}
            className="ui-transition rounded-md px-2 py-0.5 text-2xs text-[var(--state-danger)] hover:bg-[var(--cta-danger-bg)]"
          >
            停止
          </button>
        )}
      </div>
    </div>
  );
}

export function ResumeGoalBanner(props: {
  readonly goal: AgentOsGoal;
  readonly submitting: boolean;
  readonly onResume: () => void;
}) {
  return (
    <div
      data-goal-resume-banner="true"
      className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-2xs"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="font-medium text-[var(--text-primary)]">
          当前 Goal 已失败，可基于此会话创建关联恢复 Goal。
        </p>
        <p className="text-[var(--text-muted)]">
          仅恢复会话上下文，不会自动恢复已清理隔离区中的未合并文件变更。
          {props.goal.resume_reason ? `（${props.goal.resume_reason}）` : ""}
        </p>
      </div>
      <button
        type="button"
        data-resume-goal-btn="true"
        disabled={props.submitting}
        onClick={props.onResume}
        className="ui-transition shrink-0 rounded-lg bg-[var(--cta-primary-bg)] px-2.5 py-1 text-2xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-50"
      >
        基于当前会话创建恢复 Goal
      </button>
    </div>
  );
}

export function HistoryPaginationBar(props: {
  readonly hasMoreHistory?: boolean;
  readonly loadingHistory?: boolean;
  readonly historyError?: string | null;
  readonly onLoadOlder?: () => void;
  readonly onRetryHistory?: () => void;
}) {
  if (!props.hasMoreHistory && !props.historyError) return null;
  return (
    <div className="mb-3 flex items-center justify-center gap-2">
      {props.hasMoreHistory && props.onLoadOlder && (
        <button
          type="button"
          data-load-older-history="true"
          disabled={props.loadingHistory}
          onClick={props.onLoadOlder}
          className="ui-transition rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3 py-1 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          {props.loadingHistory ? "正在加载更早历史…" : "加载更早历史"}
        </button>
      )}
      {props.historyError && (
        <span role="status" className="text-2xs text-[var(--state-warning)]">
          {props.historyError}
        </span>
      )}
      {!props.hasMoreHistory && props.historyError && props.onRetryHistory && (
        <button
          type="button"
          data-retry-history="true"
          disabled={props.loadingHistory}
          onClick={props.onRetryHistory}
          className="ui-transition rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          立即重试
        </button>
      )}
    </div>
  );
}

export function JumpToLatestBar(props: {
  readonly missedLiveCount?: number;
  readonly loading?: boolean;
  readonly onJumpToLatest: () => void;
}) {
  const count = props.missedLiveCount ?? 0;
  return (
    <div
      data-jump-to-latest-bar="true"
      className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-sky-500/35 bg-sky-500/10 px-3 py-1.5 text-2xs"
    >
      <span className="text-[var(--text-secondary)]">
        {count > 0
          ? `当前正在浏览历史记录（已有 ${count} 条新动态未展示）`
          : "当前正在浏览历史记录窗口"}
      </span>
      <button
        type="button"
        data-jump-to-latest="true"
        disabled={props.loading}
        onClick={props.onJumpToLatest}
        className="ui-transition shrink-0 rounded-lg bg-[var(--cta-primary-bg)] px-2.5 py-1 text-2xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-50"
      >
        {props.loading ? "正在同步…" : "返回最新"}
      </button>
    </div>
  );
}
