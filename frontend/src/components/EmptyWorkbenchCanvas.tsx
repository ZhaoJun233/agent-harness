import { FileIcon, MonitorIcon, PanelIcon, RefreshIcon, TerminalIcon } from "./Icons";

export interface EmptyWorkbenchCanvasProps {
  readonly sidebarOpen: boolean;
  readonly onOpenTerminal: () => void;
  readonly onOpenCodeEditor: () => void;
  readonly onOpenPreview: () => void;
  readonly onOpenSidebar: () => void;
  readonly onResetLayout: () => void;
}

export function EmptyWorkbenchCanvas(props: EmptyWorkbenchCanvasProps) {
  return (
    <section
      data-empty-workbench="true"
      className="flex min-w-0 flex-1 flex-col items-center justify-center bg-[var(--bg-canvas)] px-6 py-10"
    >
      <div className="w-full max-w-md space-y-5 text-center">
        <div className="space-y-1.5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">工作区主画布已收起</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            选择以下任一工作区重新展开，或使用顶部与快捷键切换三主区布局。
          </p>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <button
            type="button"
            onClick={props.onOpenTerminal}
            className="flex flex-col items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-elevated)]"
          >
            <TerminalIcon className="h-4 w-4 text-[var(--state-running)]" />
            <span>打开终端画布</span>
            <span className="font-mono text-2xs text-[var(--text-muted)]">Ctrl+`</span>
          </button>

          <button
            type="button"
            onClick={props.onOpenCodeEditor}
            className="flex flex-col items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-elevated)]"
          >
            <FileIcon className="h-4 w-4 text-[var(--state-completed)]" />
            <span>打开代码编辑</span>
            <span className="font-mono text-2xs text-[var(--text-muted)]">Ctrl+J</span>
          </button>

          <button
            type="button"
            onClick={props.onOpenPreview}
            className="flex flex-col items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-elevated)]"
          >
            <MonitorIcon className="h-4 w-4 text-[var(--state-verifying)]" />
            <span>打开页面预览</span>
            <span className="font-mono text-2xs text-[var(--text-muted)]">预览代理</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3 pt-1 text-xs">
          {!props.sidebarOpen && (
            <button
              type="button"
              onClick={props.onOpenSidebar}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] px-2.5 py-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <PanelIcon className="h-3.5 w-3.5" />
              <span>展开左侧栏</span>
              <span className="font-mono text-2xs text-[var(--text-muted)]">(Ctrl+B)</span>
            </button>
          )}
          <button
            type="button"
            onClick={props.onResetLayout}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] px-2.5 py-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            <span>恢复默认布局</span>
          </button>
        </div>
      </div>
    </section>
  );
}
