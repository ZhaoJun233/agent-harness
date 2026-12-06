import type { CSSProperties, KeyboardEvent, PointerEvent } from "react";

export interface SplitSashProps {
  readonly axis: "col" | "row";
  readonly label: string;
  readonly valueNow: number;
  readonly valueMin: number;
  readonly valueMax: number;
  readonly valueText?: string;
  readonly dragging: boolean;
  readonly snappedCollapsed?: boolean;
  readonly badgeText?: string | null;
  readonly style?: CSSProperties;
  readonly onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  readonly onDoubleClick?: () => void;
  readonly onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
}

export function SplitSash(props: SplitSashProps) {
  const isCol = props.axis === "col";
  const orientation = isCol ? "vertical" : "horizontal";
  const wrapCls = isCol ? "w-px h-full" : "h-px w-full";
  const hitCls = isCol
    ? "h-full w-px cursor-col-resize after:inset-y-0 after:-left-[3.5px] after:-right-[3.5px]"
    : "w-full h-px cursor-row-resize after:inset-x-0 after:-top-[3.5px] after:-bottom-[3.5px]";
  const barBaseCls = isCol
    ? "inset-y-0 left-1/2 w-[2px] -translate-x-1/2"
    : "inset-x-0 top-1/2 h-[2px] -translate-y-1/2";
  const activeBarCls = props.dragging
    ? props.snappedCollapsed
      ? "bg-[var(--state-warning)] delay-0"
      : "bg-[var(--state-running)] delay-0"
    : "bg-transparent delay-120 group-hover/sash:bg-[var(--state-running)]/80 group-focus-within/sash:bg-[var(--state-running)]";
  const badgePosCls = isCol ? "top-3 left-2.5" : "right-3 -top-7";

  return (
    <div style={props.style} className={`group/sash relative z-20 shrink-0 select-none ${wrapCls}`}>
      <hr
        tabIndex={0}
        aria-orientation={orientation}
        aria-label={props.label}
        aria-valuenow={Math.round(props.valueNow)}
        aria-valuemin={Math.round(props.valueMin)}
        aria-valuemax={Math.round(props.valueMax)}
        aria-valuetext={props.valueText}
        data-split-sash={props.axis}
        data-dragging={props.dragging ? "true" : "false"}
        onPointerDown={props.onPointerDown}
        onDoubleClick={props.onDoubleClick}
        onKeyDown={props.onKeyDown}
        className={`relative m-0 border-0 bg-[var(--border-hairline)] focus-visible:outline-none after:absolute after:content-[''] ${hitCls}`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute transition-colors duration-150 ${barBaseCls} ${activeBarCls}`}
      />
      {props.dragging && props.badgeText && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute z-30 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-2xs whitespace-nowrap text-[var(--text-primary)] shadow-sm tabular-nums ${badgePosCls}`}
        >
          {props.badgeText}
        </span>
      )}
    </div>
  );
}
