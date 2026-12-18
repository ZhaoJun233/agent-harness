import type { ShutdownFailureState } from "../hooks/shutdownCoordinator";
import type { useDaemonDiagnostics } from "../hooks/useDaemonDiagnostics";
import type { ActiveWorkspaceWorkSummary } from "../types/workspaces";

interface CloseConfirmModalProps {
  readonly open: boolean;
  readonly busy: boolean;
  readonly diagnostics?: ReturnType<typeof useDaemonDiagnostics>;
  readonly activeWorkspaces?: readonly ActiveWorkspaceWorkSummary[];
  readonly dirtyTabCount?: number;
  readonly shutdownFailure?: ShutdownFailureState | null;
  readonly onCancel: () => void;
  readonly onCloseWindowOnly?: () => Promise<void>;
  readonly onConfirmForceClose: () => Promise<void>;
  readonly onConfirmExplicitForceExit?: () => Promise<void>;
}

function ShutdownFailurePanel({ failure }: { readonly failure: ShutdownFailureState }) {
  return (
    <div
      role="alert"
      data-close-shutdown-failure="true"
      className="mt-3 space-y-1.5 rounded-xl border border-rose-500/45 bg-rose-500/10 p-2.5 text-2xs text-[var(--state-danger)]"
    >
      <div className="flex items-center justify-between gap-2 font-medium">
        <span>{failure.message}</span>
        {failure.remaining !== null && (
          <span className="shrink-0 font-mono tabular-nums">剩余：{failure.remaining}</span>
        )}
      </div>
      {failure.failures.length > 0 && (
        <ul className="max-h-32 space-y-1 overflow-y-auto text-[var(--text-secondary)]">
          {failure.failures.map((item, idx) => (
            <li
              key={`${item.workspaceId ?? "global"}-${item.targetId ?? idx}-${item.reason}`}
              className="rounded bg-[var(--bg-elevated)] px-2 py-1 font-mono text-3xs"
            >
              {item.workspaceId ? `[${item.workspaceId}] ` : ""}
              {item.targetId ? `${item.targetId}: ` : ""}
              {item.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function resolveCloseModalCopy(hasActiveWork: boolean, dirtyTabCount: number) {
  const hasDirtyTabs = dirtyTabCount > 0;
  if (hasActiveWork && hasDirtyTabs) {
    return {
      heading: "仍有运行中任务与未保存文件",
      description: `当前仍有活跃 Agent 在后台运行，且存在 ${dirtyTabCount} 个未保存的代码编辑标签。您可以仅关闭桌面窗口让 lockbayd 继续在后台执行，或停止活跃任务后退出；关闭桌面窗口都会放弃未保存编辑草稿。`,
      windowOnlyLabel: "仅关闭桌面窗口（后台运行）",
      confirmLabel: "停止活跃任务并退出",
    };
  }
  if (!hasActiveWork && hasDirtyTabs) {
    return {
      heading: "仍有未保存的编辑文件",
      description: `当前仍有 ${dirtyTabCount} 个代码编辑标签存在未保存修改。直接关闭窗口将放弃这些未保存内容。`,
      windowOnlyLabel: null,
      confirmLabel: "放弃修改并退出",
    };
  }
  return {
    heading: "仍有 Agent 正在执行",
    description:
      "您可以仅关闭桌面窗口（lockbayd 与活跃 Agent 将继续在后台运行，下次打开自动重连），或停止全部受影响工作区的活跃任务并退出。",
    windowOnlyLabel: "仅关闭桌面窗口（后台运行）",
    confirmLabel: "停止活跃任务并退出",
  };
}

function resolvePrimaryButtonLabel(
  busy: boolean,
  hasFailure: boolean,
  confirmLabel: string,
): string {
  if (busy) return "正在清理...";
  return hasFailure ? "重试停止" : confirmLabel;
}

function resolveModalHeader(
  diagnostics: ReturnType<typeof useDaemonDiagnostics> | undefined,
  hasActiveWork: boolean,
  dirtyTabCount: number,
) {
  if (!diagnostics?.active && !diagnostics?.uncertain) {
    return resolveCloseModalCopy(hasActiveWork, dirtyTabCount);
  }
  return {
    heading: "关闭前请确认跨工作区任务",
    description: diagnostics.uncertain
      ? "无法确认当前活跃任务。退出可能会中断其他工作区的任务。"
      : `所有工作区共有 ${diagnostics.snapshot?.active_goals_count} 个活跃 Goal、${diagnostics.snapshot?.active_processes_count} 个活跃进程。退出可能会中断任务。`,
    windowOnlyLabel: "仅关闭桌面窗口（后台运行）",
    confirmLabel: "确认退出",
  };
}

export function CloseConfirmModal({
  open,
  busy,
  diagnostics,
  activeWorkspaces = [],
  dirtyTabCount = 0,
  shutdownFailure = null,
  onCancel,
  onCloseWindowOnly,
  onConfirmForceClose,
  onConfirmExplicitForceExit,
}: CloseConfirmModalProps) {
  if (!open) return null;

  const totalAgents = activeWorkspaces.reduce((sum, item) => sum + item.activeAgents, 0);
  const hasActiveWork = activeWorkspaces.length > 0;
  const hasDirtyTabs = dirtyTabCount > 0;
  const { heading, description, windowOnlyLabel, confirmLabel } = resolveModalHeader(
    diagnostics,
    hasActiveWork,
    dirtyTabCount,
  );
  const primaryLabel = resolvePrimaryButtonLabel(busy, shutdownFailure !== null, confirmLabel);

  return (
    <div
      data-security-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-xs"
      style={{ backgroundColor: "var(--overlay-scrim)" }}
    >
      <div className="w-full max-w-lg rounded-2xl border border-rose-500/45 bg-[var(--bg-card)] p-5 shadow-2xl">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">{heading}</h2>
        <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">{description}</p>

        {hasDirtyTabs && (
          <div
            data-close-dirty-summary="true"
            className="mt-3 flex items-center justify-between rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-2xs text-[var(--state-warning)]"
          >
            <span>未保存代码编辑标签（关闭窗口将放弃未保存更改）</span>
            <span className="font-mono font-semibold tabular-nums">{dirtyTabCount} 个文件</span>
          </div>
        )}

        {hasActiveWork && (
          <div
            data-close-workspace-summary="true"
            className="mt-3 space-y-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-2.5"
          >
            <div className="flex items-center justify-between text-2xs font-medium text-[var(--text-muted)]">
              <span>受影响的常驻仓库 ({activeWorkspaces.length})</span>
              <span className="font-mono tabular-nums">活跃 Agent：{totalAgents}</span>
            </div>
            <ul className="max-h-36 space-y-1 overflow-y-auto">
              {activeWorkspaces.map((item) => (
                <li
                  key={item.workspaceId}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1.5 text-2xs"
                >
                  <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                    {item.name}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.orchestratorRunning && (
                      <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-3xs text-[var(--state-running)]">
                        编排器运行中
                      </span>
                    )}
                    <span className="font-mono text-3xs text-[var(--text-secondary)] tabular-nums">
                      {item.activeAgents} Agent
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {shutdownFailure && <ShutdownFailurePanel failure={shutdownFailure} />}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            继续运行
          </button>
          {windowOnlyLabel && onCloseWindowOnly && (
            <button
              type="button"
              data-close-window-only="true"
              disabled={busy}
              onClick={() => void onCloseWindowOnly()}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-card)] disabled:opacity-50"
            >
              {windowOnlyLabel}
            </button>
          )}
          <button
            type="button"
            data-close-force-stop="true"
            disabled={busy}
            onClick={() => void onConfirmForceClose()}
            className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
          >
            {primaryLabel}
          </button>
          {shutdownFailure && onConfirmExplicitForceExit && (
            <button
              type="button"
              data-close-explicit-force-exit="true"
              disabled={busy}
              onClick={() => void onConfirmExplicitForceExit()}
              className="rounded-lg border border-rose-500/50 bg-[var(--cta-danger-bg)] px-3.5 py-1.5 text-xs font-semibold text-[var(--state-danger)] transition hover:bg-rose-500/20 disabled:opacity-50"
            >
              强制退出
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
