import { useEffect, useState } from "react";
import { CloseIcon, TerminalIcon } from "./Icons";

export interface TerminalEmptyOverlayProps {
  readonly isBusy: boolean;
  readonly hasOutput: boolean;
}

export interface TerminalResidualBannerProps {
  readonly visible: boolean;
  readonly onClear: () => void;
  readonly onDismiss: () => void;
}

function formatElapsed(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function TerminalResidualBanner({
  visible,
  onClear,
  onDismiss,
}: TerminalResidualBannerProps) {
  if (!visible) return null;
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-1 text-2xs text-[var(--text-secondary)]">
      <span className="truncate">上轮运行输出残留</span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onClear}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[var(--text-primary)] hover:bg-[var(--bg-card)]"
        >
          清屏
        </button>
        <button
          type="button"
          aria-label="关闭残留提示"
          onClick={onDismiss}
          className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <CloseIcon className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

export function TerminalEmptyOverlay({ isBusy, hasOutput }: TerminalEmptyOverlayProps) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!isBusy || hasOutput) {
      setElapsedSec(0);
      return;
    }
    const timer = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasOutput, isBusy]);

  if (isBusy && !hasOutput) {
    return (
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--bg-terminal)]/75 p-4 text-center">
        <span className="h-2 w-2 animate-ping rounded-full bg-[var(--state-running)]" />
        <p className="text-xs font-medium text-[var(--text-primary)]">正在等待 CLI 首批输出...</p>
        <p className="font-mono text-2xs text-[var(--text-muted)] tabular-nums">
          已等待 {formatElapsed(elapsedSec)}
        </p>
      </div>
    );
  }

  if (!isBusy && !hasOutput) {
    return (
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 p-4 text-center">
        <TerminalIcon className="h-5 w-5 text-[var(--text-muted)]" />
        <p className="text-xs font-medium text-[var(--text-secondary)]">终端工位待命中</p>
        <p className="text-2xs text-[var(--text-muted)]">
          可点击「启动」开启自由终端，或从顶部启动队列自动执行任务
        </p>
      </div>
    );
  }

  return null;
}
