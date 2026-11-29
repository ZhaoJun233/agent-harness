import type { ActiveWorkspaceWorkSummary } from "../types/workspaces";

interface CloseConfirmModalProps {
  readonly open: boolean;
  readonly busy: boolean;
  readonly activeWorkspaces?: readonly ActiveWorkspaceWorkSummary[];
  readonly onCancel: () => void;
  readonly onConfirmForceClose: () => Promise<void>;
}

export function CloseConfirmModal({
  open,
  busy,
  activeWorkspaces = [],
  onCancel,
  onConfirmForceClose,
}: CloseConfirmModalProps) {
  if (!open) return null;

  const totalAgents = activeWorkspaces.reduce((sum, item) => sum + item.activeAgents, 0);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-xs"
      style={{ backgroundColor: "var(--overlay-scrim)" }}
    >
      <div className="w-full max-w-md rounded-2xl border border-rose-500/45 bg-[var(--bg-card)] p-5 shadow-2xl">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">仍有 Agent 正在执行</h2>
        <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
          当前仍有运行中、验收中或待审批的终端进程。直接关闭窗口将强杀全部受影响工作区的子进程树并中断任务。
        </p>

        {activeWorkspaces.length > 0 && (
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

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            继续运行
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onConfirmForceClose()}
            className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
          >
            {busy ? "正在清理..." : "强制停止并退出"}
          </button>
        </div>
      </div>
    </div>
  );
}
