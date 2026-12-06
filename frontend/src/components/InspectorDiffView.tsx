import { useState } from "react";
import { DIFF_SIDEBAR_SNAP_COLLAPSE_PX } from "../hooks/inspectorTabLayout";
import {
  DIFF_SIDEBAR_DEFAULT_WIDTH,
  DIFF_SIDEBAR_MAX_WIDTH,
  DIFF_SIDEBAR_MIN_WIDTH,
} from "../hooks/layoutPrefsSchema";
import { useSplitResize } from "../hooks/useSplitResize";
import type { ParsedDiffFile } from "../types/diff";
import { DiffFileSidebar } from "./DiffFileSidebar";
import { DiffFileViewer, type SendDiffLineHandler } from "./DiffFileViewer";
import { PanelIcon } from "./Icons";
import { SplitSash } from "./SplitSash";

export interface InspectorDiffViewProps {
  readonly parsedFiles: readonly ParsedDiffFile[];
  readonly selectedFileId: string | null;
  readonly compact: boolean;
  readonly sidebarOpen?: boolean;
  readonly sidebarWidth?: number;
  readonly onToggleSidebar?: () => void;
  readonly onCommitSidebarWidth?: (width: number) => void;
  readonly onCollapseSidebar?: () => void;
  readonly onResetSidebarWidth?: () => void;
  readonly onSelectFile: (fileId: string) => void;
  readonly onSendDiffLine?: SendDiffLineHandler;
}

function CollapsedDiffStrip({
  compact,
  onExpand,
}: {
  readonly compact: boolean;
  readonly onExpand: () => void;
}) {
  return (
    <div
      className={`flex shrink-0 items-center justify-center bg-[var(--bg-sidebar)] ${
        compact
          ? "border-b border-[var(--border-hairline)] px-2 py-1"
          : "w-7 flex-col border-r border-[var(--border-hairline)] pt-2"
      }`}
    >
      <button
        type="button"
        data-testid="expand-diff-sidebar"
        aria-label="展开变更文件栏"
        title="展开变更文件栏"
        onClick={onExpand}
        className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <PanelIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function InspectorDiffView(props: InspectorDiffViewProps) {
  const [localOpen, setLocalOpen] = useState(true);
  const [localWidth, setLocalWidth] = useState(DIFF_SIDEBAR_DEFAULT_WIDTH);
  const open = props.sidebarOpen ?? localOpen;
  const width = props.sidebarWidth ?? localWidth;
  const toggleSidebar = props.onToggleSidebar ?? (() => setLocalOpen((v) => !v));
  const collapseSidebar = props.onCollapseSidebar ?? (() => setLocalOpen(false));

  const resize = useSplitResize({
    axis: "col",
    value: width,
    min: DIFF_SIDEBAR_MIN_WIDTH,
    max: DIFF_SIDEBAR_MAX_WIDTH,
    snapCollapseThreshold: DIFF_SIDEBAR_SNAP_COLLAPSE_PX,
    onCommit: props.onCommitSidebarWidth ?? ((w: number) => setLocalWidth(w)),
    onSnapCollapse: collapseSidebar,
    onReset: props.onResetSidebarWidth ?? (() => setLocalWidth(DIFF_SIDEBAR_DEFAULT_WIDTH)),
  });
  const activeWidth = resize.liveValue ?? width;

  return (
    <div
      className={`flex min-h-0 flex-1 overflow-hidden ${props.compact ? "flex-col" : "flex-row"}`}
    >
      {open ? (
        <>
          <DiffFileSidebar
            files={props.parsedFiles}
            selectedFileId={props.selectedFileId}
            compact={props.compact}
            width={activeWidth}
            hasExternalSash={!props.compact}
            onCollapse={collapseSidebar}
            onSelectFile={props.onSelectFile}
          />
          {!props.compact && (
            <SplitSash
              axis="col"
              label="调整变更文件栏宽度"
              valueNow={activeWidth}
              valueMin={DIFF_SIDEBAR_MIN_WIDTH}
              valueMax={DIFF_SIDEBAR_MAX_WIDTH}
              valueText={`${activeWidth} px`}
              dragging={resize.dragging}
              snappedCollapsed={resize.snappedCollapsed}
              badgeText={resize.snappedCollapsed ? "松手折叠" : `${activeWidth} px`}
              onPointerDown={resize.handlePointerDown}
              onDoubleClick={resize.handleDoubleClick}
              onKeyDown={resize.handleKeyDown}
            />
          )}
        </>
      ) : (
        <CollapsedDiffStrip compact={props.compact} onExpand={toggleSidebar} />
      )}
      <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)]">
        <DiffFileViewer files={props.parsedFiles} onSendLineToTerminal={props.onSendDiffLine} />
      </div>
    </div>
  );
}
