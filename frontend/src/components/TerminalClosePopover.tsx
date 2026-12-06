import { useEffect } from "react";

export interface TerminalClosePopoverProps {
  readonly open: boolean;
  readonly agentId: string;
  readonly displayName: string;
  readonly busy: boolean;
  readonly onHide: () => void;
  readonly onKillAndClose: () => void;
  readonly onCancel: () => void;
}

export function TerminalClosePopover(props: TerminalClosePopoverProps) {
  const { open, onCancel } = props;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel, open]);

  if (!open) return null;

  return (
    <div
      data-close-slot-popover={props.agentId}
      role="dialog"
      aria-label="关闭运行中终端选项"
      className="absolute top-10 right-2 z-30 w-64 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 shadow-lg"
    >
      <p className="text-xs font-semibold text-[var(--text-primary)]">
        「{props.displayName}」正在运行
      </p>
      <p className="mt-1 text-2xs leading-relaxed text-[var(--text-secondary)]">
        选择隐藏以保留后台 PTY，或立即强杀并关闭窗格。
      </p>
      <div className="mt-2.5 flex flex-col gap-1.5">
        <button
          type="button"
          onClick={props.onHide}
          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-left text-2xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--state-running)] hover:bg-[var(--bg-chrome)]"
        >
          仅隐藏到后台保活（左侧树可点回）
        </button>
        <button
          type="button"
          disabled={props.busy}
          onClick={props.onKillAndClose}
          className="rounded-md bg-rose-600 px-2.5 py-1.5 text-left text-2xs font-medium text-white transition-colors hover:bg-rose-500 disabled:opacity-50"
        >
          强杀进程并关闭
        </button>
        <button
          type="button"
          onClick={props.onCancel}
          className="rounded-md px-2.5 py-1 text-center text-2xs text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-canvas)] hover:text-[var(--text-primary)]"
        >
          取消
        </button>
      </div>
    </div>
  );
}
