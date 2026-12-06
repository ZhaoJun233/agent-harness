import type { ReactNode } from "react";
import {
  PREVIEW_FREE_MAX_HEIGHT,
  PREVIEW_FREE_MAX_WIDTH,
  PREVIEW_FREE_MIN_HEIGHT,
  PREVIEW_FREE_MIN_WIDTH,
} from "../hooks/inspectorTabLayout";
import type { PreviewFreeSize } from "../hooks/layoutPrefsSchema";
import { useSplitResize } from "../hooks/useSplitResize";

export interface PreviewFreeformHandleProps {
  readonly size: PreviewFreeSize;
  readonly onCommitSize: (next: PreviewFreeSize) => void;
  readonly onResetSize?: () => void;
  readonly children: ReactNode;
}

export function PreviewFreeformHandle({
  size,
  onCommitSize,
  onResetSize,
  children,
}: PreviewFreeformHandleProps) {
  const widthResize = useSplitResize({
    axis: "col",
    value: size.width,
    min: PREVIEW_FREE_MIN_WIDTH,
    max: PREVIEW_FREE_MAX_WIDTH,
    step: 20,
    onCommit: (nextW) => onCommitSize({ width: nextW, height: size.height }),
    onReset: onResetSize,
  });
  const heightResize = useSplitResize({
    axis: "row",
    value: size.height,
    min: PREVIEW_FREE_MIN_HEIGHT,
    max: PREVIEW_FREE_MAX_HEIGHT,
    step: 20,
    onCommit: (nextH) => onCommitSize({ width: size.width, height: nextH }),
    onReset: onResetSize,
  });

  const liveW = widthResize.liveValue ?? size.width;
  const liveH = heightResize.liveValue ?? size.height;
  const dragging = widthResize.dragging || heightResize.dragging;

  return (
    <div
      data-preview-freeform="true"
      style={{ width: `${liveW}px`, height: `${liveH}px` }}
      className="relative shrink-0 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-white shadow-lg"
    >
      {children}
      <hr
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="调整自由预览宽度"
        aria-valuenow={Math.round(liveW)}
        aria-valuemin={PREVIEW_FREE_MIN_WIDTH}
        aria-valuemax={PREVIEW_FREE_MAX_WIDTH}
        data-freeform-handle="right"
        onPointerDown={widthResize.handlePointerDown}
        onDoubleClick={widthResize.handleDoubleClick}
        onKeyDown={widthResize.handleKeyDown}
        className="absolute inset-y-0 right-0 z-20 m-0 h-full w-2 cursor-col-resize border-0 bg-transparent transition-colors hover:bg-[var(--state-running)]/30 focus-visible:outline-none"
      />
      <hr
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="调整自由预览高度"
        aria-valuenow={Math.round(liveH)}
        aria-valuemin={PREVIEW_FREE_MIN_HEIGHT}
        aria-valuemax={PREVIEW_FREE_MAX_HEIGHT}
        data-freeform-handle="bottom"
        onPointerDown={heightResize.handlePointerDown}
        onDoubleClick={heightResize.handleDoubleClick}
        onKeyDown={heightResize.handleKeyDown}
        className="absolute inset-x-0 bottom-0 z-20 m-0 h-2 w-full cursor-row-resize border-0 bg-transparent transition-colors hover:bg-[var(--state-running)]/30 focus-visible:outline-none"
      />
      <span
        data-freeform-badge="true"
        data-dragging={dragging ? "true" : "false"}
        className={`pointer-events-none absolute right-2.5 bottom-2.5 z-30 rounded border px-1.5 py-0.5 font-mono text-2xs tabular-nums transition-opacity ${
          dragging
            ? "border-[var(--state-running)] bg-[var(--bg-elevated)] text-[var(--text-primary)] opacity-100 shadow-sm"
            : "border-[var(--border-hairline)] bg-[var(--bg-card)]/90 text-[var(--text-secondary)] opacity-85"
        }`}
      >
        {`${liveW} × ${liveH} px`}
      </span>
    </div>
  );
}
