import { formatAgentWithId } from "../hooks/useAgentAliases";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import { TASK_STATUS_META } from "../types/statusMeta";
import { CloseIcon, RefreshIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

export interface InspectorHeaderProps {
  readonly target: DiffDrawerTarget | null;
  readonly aliases: Readonly<Record<string, string>>;
  readonly activeWorktreeId: string | null;
  readonly baseCommit: string | null;
  readonly busy: boolean;
  readonly wideView?: boolean;
  readonly onToggleWideView?: () => void;
  readonly onReload: () => void;
  readonly onClose: () => void;
}

export function InspectorHeader(opts: InspectorHeaderProps) {
  const {
    target,
    aliases,
    activeWorktreeId,
    baseCommit,
    busy,
    wideView = false,
    onToggleWideView,
    onReload,
    onClose,
  } = opts;
  const taskMeta = target?.taskStatus ? TASK_STATUS_META[target.taskStatus] : null;
  const effectiveTitle = target?.agentId
    ? `${target.title} · ${formatAgentWithId(target.agentId, aliases)}`
    : (target?.title ?? "工作区检视面板");
  const baseText = baseCommit ? ` · Base ${baseCommit.slice(0, 7)}` : "";
  const subtitle = activeWorktreeId
    ? `Worktree: ${activeWorktreeId}${baseText}`
    : "未选定隔离区变更，可浏览主仓库文件或选择任务";

  return (
    <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-4 py-2.5">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h2 className="truncate text-xs font-semibold text-[var(--text-primary)]">
            {effectiveTitle}
          </h2>
          {taskMeta && (
            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-3xs ${taskMeta.badgeStyle}`}
            >
              <StatusDot tone={taskMeta.tone} pulse={taskMeta.pulse} sizeClass="h-1.5 w-1.5" />
              {taskMeta.label}
            </span>
          )}
        </div>
        <p className="mt-0.5 truncate font-mono text-3xs text-[var(--text-muted)]">{subtitle}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {onToggleWideView && (
          <button
            type="button"
            aria-pressed={wideView}
            title={wideView ? "恢复标准视图" : "临时收起左栏并加宽右侧面板"}
            onClick={onToggleWideView}
            className={`rounded-md border px-2 py-0.5 text-3xs font-medium transition ${
              wideView
                ? "border-[var(--state-running)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            }`}
          >
            {wideView ? "标准宽" : "宽视图"}
          </button>
        )}
        {target && (
          <button
            type="button"
            title="刷新变更与日志"
            disabled={busy}
            onClick={onReload}
            className="rounded-md border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          aria-label="收起检视面板"
          title="收起面板 (Ctrl+J / Esc)"
          onClick={onClose}
          className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
