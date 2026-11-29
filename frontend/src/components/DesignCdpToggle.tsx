import type { CdpStatusResponse } from "../types/designMode";

export interface DesignCdpToggleProps {
  readonly cdpStatus: CdpStatusResponse | null;
  readonly captureWithCdp: boolean;
  readonly disabled?: boolean;
  readonly onToggle: (next: boolean) => void;
}

export function DesignCdpToggle(props: DesignCdpToggleProps) {
  const { cdpStatus, captureWithCdp, disabled = false, onToggle } = props;
  const cdpUnavailable = cdpStatus?.available === false;
  const checkboxDisabled = disabled || cdpUnavailable;
  const checked = cdpUnavailable ? false : captureWithCdp;
  return (
    <div className="flex flex-wrap items-center justify-between gap-1.5 text-3xs">
      <label
        title={cdpUnavailable ? "未检测到本机 Edge/Chrome，CDP 截图不可用" : undefined}
        className={`inline-flex items-center gap-1.5 text-[var(--text-secondary)] ${
          checkboxDisabled
            ? "cursor-not-allowed opacity-50"
            : "cursor-pointer hover:text-[var(--text-primary)]"
        }`}
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={checkboxDisabled}
          onChange={(e) => onToggle(e.target.checked)}
          className="h-3.5 w-3.5 rounded border-[var(--border-subtle)] accent-[var(--state-running)] disabled:cursor-not-allowed"
        />
        <span>附带元素像素截图与深度日志 (CDP)</span>
      </label>
      {cdpStatus?.available && (
        <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[var(--state-completed)]">
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full bg-[var(--state-completed)]"
          />
          <span>{cdpStatus.browser_name ?? "Edge/Chrome"}</span>
        </span>
      )}
      {cdpStatus && !cdpStatus.available && (
        <span className="rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[var(--text-muted)]">
          未检测到本机 Edge/Chrome（自动降级纯文本）
        </span>
      )}
    </div>
  );
}
