import type { InspectorTab } from "../hooks/layoutPrefsSchema";
import { formatAgentWithId } from "../hooks/useAgentAliases";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import { TASK_STATUS_META } from "../types/statusMeta";
import { CloseIcon, MaximizeIcon, RefreshIcon } from "./Icons";
import { InspectorTabBar } from "./InspectorTabBar";
import { StatusDot } from "./StatusDot";

export interface InspectorHeaderProps {
  readonly openTabs?: readonly InspectorTab[];
  readonly activeTab: InspectorTab;
  readonly diffFileCount: number;
  readonly hasWorktree: boolean;
  readonly hasTask: boolean;
  readonly hasLogWarning: boolean;
  readonly target: DiffDrawerTarget | null;
  readonly aliases: Readonly<Record<string, string>>;
  readonly activeWorktreeId: string | null;
  readonly baseCommit: string | null;
  readonly busy: boolean;
  readonly wideView?: boolean;
  readonly onChangeTab: (tab: InspectorTab) => void;
  readonly onCloseTab?: (tab: InspectorTab) => void;
  readonly onOpenTab?: (tab: InspectorTab) => void;
  readonly onToggleWideView?: () => void;
  readonly onReload: () => void;
  readonly onClose: () => void;
}

function resolveContextLabel(
  target: DiffDrawerTarget | null,
  aliases: Readonly<Record<string, string>>,
  activeWorktreeId: string | null,
): string | null {
  if (target?.agentId) return formatAgentWithId(target.agentId, aliases);
  return activeWorktreeId ? `wt:${activeWorktreeId}` : null;
}

function InspectorContextChip(opts: {
  readonly target: DiffDrawerTarget | null;
  readonly aliases: Readonly<Record<string, string>>;
  readonly activeWorktreeId: string | null;
  readonly baseCommit: string | null;
}) {
  const { target, aliases, activeWorktreeId, baseCommit } = opts;
  const taskMeta = target?.taskStatus ? TASK_STATUS_META[target.taskStatus] : null;
  const contextLabel = resolveContextLabel(target, aliases, activeWorktreeId);
  if (!contextLabel && !taskMeta) return null;

  const baseText = baseCommit ? ` · Base ${baseCommit.slice(0, 7)}` : "";
  const fullTooltip = target
    ? `${target.title}${activeWorktreeId ? ` · ${activeWorktreeId}${baseText}` : ""}`
    : undefined;

  return (
    <div title={fullTooltip} className="hidden items-center gap-1.5 pr-1 sm:flex">
      {contextLabel && (
        <span className="max-w-36 truncate rounded bg-[var(--bg-canvas)]/80 px-1.5 py-0.5 font-mono text-2xs text-[var(--text-secondary)]">
          {contextLabel}
        </span>
      )}
      {taskMeta && (
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs ${taskMeta.badgeStyle}`}
        >
          <StatusDot tone={taskMeta.tone} pulse={taskMeta.pulse} sizeClass="h-1.5 w-1.5" />
          {taskMeta.label}
        </span>
      )}
      <span aria-hidden="true" className="h-3.5 w-px bg-[var(--border-hairline)]" />
    </div>
  );
}

export function InspectorHeader(opts: InspectorHeaderProps) {
  const wideView = opts.wideView ?? false;
  return (
    <div
      data-inspector-header="true"
      className="@container flex min-h-9 flex-nowrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-2.5 py-1"
    >
      <InspectorTabBar
        openTabs={opts.openTabs}
        activeTab={opts.activeTab}
        diffFileCount={opts.diffFileCount}
        hasWorktree={opts.hasWorktree}
        hasTask={opts.hasTask}
        hasLogWarning={opts.hasLogWarning}
        onChangeTab={opts.onChangeTab}
        onCloseTab={opts.onCloseTab}
        onOpenTab={opts.onOpenTab}
      />

      <div className="flex shrink-0 items-center gap-1">
        <InspectorContextChip
          target={opts.target}
          aliases={opts.aliases}
          activeWorktreeId={opts.activeWorktreeId}
          baseCommit={opts.baseCommit}
        />

        {opts.onToggleWideView && (
          <button
            type="button"
            aria-pressed={wideView}
            title={wideView ? "恢复标准视图" : "加宽右侧面板 / 切换宽视图"}
            onClick={opts.onToggleWideView}
            className={`ui-transition inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium ${
              wideView
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MaximizeIcon className="h-3 w-3" />
            <span className="hidden xl:inline">{wideView ? "标准宽" : "宽视图"}</span>
          </button>
        )}

        {opts.target && (
          <button
            type="button"
            title="刷新变更与日志"
            disabled={opts.busy}
            onClick={opts.onReload}
            className="ui-transition rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
          </button>
        )}

        <button
          type="button"
          aria-label="收起检视面板"
          title="收起面板 (Ctrl+J)"
          onClick={opts.onClose}
          className="ui-transition rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
