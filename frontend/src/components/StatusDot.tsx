import type { StatusTone } from "../types/statusMeta";

export interface StatusDotProps {
  readonly tone: StatusTone;
  readonly pulse?: boolean;
  readonly label?: string;
  readonly sizeClass?: string;
}

const TONE_COLOR: Record<StatusTone, string> = {
  idle: "var(--text-muted)",
  running: "var(--state-running)",
  warning: "var(--state-warning)",
  verifying: "var(--state-verifying)",
  completed: "var(--state-completed)",
  danger: "var(--state-danger)",
};

export function StatusDot({ tone, pulse = false, label, sizeClass = "h-2 w-2" }: StatusDotProps) {
  return (
    <span
      role="img"
      aria-label={label ?? tone}
      className={`inline-block shrink-0 rounded-full ${sizeClass} ${pulse ? "animate-pulse" : ""}`}
      style={{ backgroundColor: TONE_COLOR[tone] }}
    />
  );
}
