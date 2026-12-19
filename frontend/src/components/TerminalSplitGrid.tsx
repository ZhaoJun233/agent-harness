import type { ITheme } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import type { RepoLayoutPrefs } from "../hooks/layoutPrefsSchema";
import {
  isTerminalPaneBusy,
  type MountedTerminalEntry,
  resolveEntryAliases,
} from "../hooks/terminalKeepAlive";
import {
  computeSplitRatioBounds,
  computeTerminalGridGeometry,
  MIN_PANE_HEIGHT_PX,
  MIN_PANE_WIDTH_PX,
} from "../hooks/terminalSplitLayout";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import { useSplitResize } from "../hooks/useSplitResize";
import { isSlotBusy } from "../hooks/useWorkbenchLayout";
import type { AgentOsProcess } from "../types/agentOs";
import type { AgentSlotState } from "../types/protocol";
import type { WorkspaceSlice } from "../types/workspaces";
import { SplitSash } from "./SplitSash";
import { TerminalClosePopover } from "./TerminalClosePopover";
import { TerminalPane } from "./TerminalPane";

export interface TerminalSplitGridProps {
  readonly entries: readonly MountedTerminalEntry[];
  readonly visibleSlotIds: readonly string[];
  readonly activeWorkspaceId: string | null;
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly processesById?: Readonly<Record<string, AgentOsProcess>>;
  readonly aliases: Readonly<Record<string, string>>;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly repoPrefs: RepoLayoutPrefs;
  readonly focusedAgentId: string;
  readonly expandedAgentId: string | null;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly canStartManual: boolean;
  readonly xtermTheme: ITheme;
  readonly fontSize: number;
  readonly closePromptAgentId: string | null;
  readonly onFocusAgent: (agentId: string) => void;
  readonly onToggleExpandPane: (agentId: string) => void;
  readonly onStartRename: (agentId: string) => void;
  readonly onCommitRename: (agentId: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onRegisterWriter: (terminalKey: string, writer: ((text: string) => void) | null) => void;
  readonly onStartManual: (agentId: string) => void;
  readonly onKill: (agentId: string) => void;
  readonly onInspect: (slot: AgentSlotState) => void;
  readonly onInspectProcess?: (procId: string) => void;
  readonly onMessageProcess?: (procId: string, content: string) => Promise<unknown>;
  readonly onRequestCloseSlot: (agentId: string) => void;
  readonly onConfirmHideSlot: (agentId: string) => void;
  readonly onConfirmKillSlot: (agentId: string) => void;
  readonly onCancelClosePrompt: () => void;
  readonly onCommitRatio: (axis: "col" | "row", ratio: number) => void;
  readonly onResetRatio: (axis: "col" | "row") => void;
}

function TerminalGridCell(opts: {
  readonly entry: MountedTerminalEntry;
  readonly props: TerminalSplitGridProps;
  readonly placement?: { readonly gridColumn: string; readonly gridRow: string };
}) {
  const { entry, props, placement } = opts;
  const { workspaceId, slot } = entry;
  const inActive = workspaceId === props.activeWorkspaceId;
  const isVisible = placement !== undefined;
  const slotAliases = resolveEntryAliases(
    inActive,
    workspaceId,
    props.aliases,
    props.workspacesById,
    props.aliasesByRepo,
  );
  const displayName = resolveAgentDisplayName(slot.agent_id, slotAliases);
  const busy = isTerminalPaneBusy(props.busyKeys, workspaceId, slot.agent_id);
  const paneProc = inActive ? (props.processesById?.[slot.agent_id] ?? null) : null;
  const gridStyle = placement
    ? { gridColumn: placement.gridColumn, gridRow: placement.gridRow }
    : undefined;

  return (
    <div
      data-workspace-id={workspaceId}
      data-slot-id={slot.agent_id}
      style={gridStyle}
      ref={(el) => {
        if (el) el.inert = !isVisible;
      }}
      className={isVisible ? "relative flex h-full min-h-0 min-w-0 flex-col" : "hidden"}
    >
      <TerminalPane
        closing={props.busyKeys.has(`close:${workspaceId}`)}
        workspaceId={workspaceId}
        slot={slot}
        process={paneProc}
        displayName={displayName}
        isAlias={Boolean(slotAliases[slot.agent_id])}
        isFocused={inActive && props.focusedAgentId === slot.agent_id}
        isExpanded={inActive && props.expandedAgentId === slot.agent_id}
        editing={inActive && props.renamingAgentId === slot.agent_id}
        busy={busy}
        canStart={props.canStartManual}
        xtermTheme={props.xtermTheme}
        fontSize={props.fontSize}
        onFocus={props.onFocusAgent}
        onToggleExpand={props.onToggleExpandPane}
        onStartRename={props.onStartRename}
        onCommitRename={props.onCommitRename}
        onCancelRename={props.onCancelRename}
        onRegisterWriter={props.onRegisterWriter}
        onStartManual={props.onStartManual}
        onKill={props.onKill}
        onInspect={props.onInspect}
        onInspectProcess={props.onInspectProcess}
        onMessageProcess={props.onMessageProcess}
        onClose={props.onRequestCloseSlot}
      />
      <TerminalClosePopover
        open={isVisible && props.closePromptAgentId === slot.agent_id && isSlotBusy(slot)}
        agentId={slot.agent_id}
        displayName={displayName}
        busy={busy}
        onHide={() => props.onConfirmHideSlot(slot.agent_id)}
        onKillAndClose={() => props.onConfirmKillSlot(slot.agent_id)}
        onCancel={props.onCancelClosePrompt}
      />
    </div>
  );
}

export function TerminalSplitGrid(props: TerminalSplitGridProps) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = gridRef.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const sync = (): void => setSize({ width: el.clientWidth, height: el.clientHeight });
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const mkResize = (axis: "col" | "row", value: number, minPx: number) => {
    const b = computeSplitRatioBounds(axis === "col" ? size.width : size.height, minPx);
    const scale = () =>
      axis === "col"
        ? gridRef.current?.clientWidth || size.width || 800
        : gridRef.current?.clientHeight || size.height || 600;
    return {
      axis,
      value,
      min: b.min,
      max: b.max,
      step: 0.05,
      getScale: scale,
      onCommit: (nextRatio: number) => props.onCommitRatio(axis, nextRatio),
      onReset: () => props.onResetRatio(axis),
    };
  };
  const colResize = useSplitResize(mkResize("col", props.repoPrefs.colRatio, MIN_PANE_WIDTH_PX));
  const rowResize = useSplitResize(mkResize("row", props.repoPrefs.rowRatio, MIN_PANE_HEIGHT_PX));

  const geometry = computeTerminalGridGeometry({
    visibleSlotIds: props.visibleSlotIds,
    splitDirection: props.repoPrefs.splitDirection,
    threePaneLayout: props.repoPrefs.threePaneLayout,
    colRatio: colResize.liveValue ?? props.repoPrefs.colRatio,
    rowRatio: rowResize.liveValue ?? props.repoPrefs.rowRatio,
    containerWidth: size.width,
    containerHeight: size.height,
  });

  const { workspacesById: wsMap } = props;
  return (
    <div
      ref={gridRef}
      data-terminal-split-grid="true"
      data-split-mode={geometry.mode}
      style={{
        gridTemplateColumns: geometry.gridTemplateColumns,
        gridTemplateRows: geometry.gridTemplateRows,
      }}
      className="relative grid min-h-0 flex-1 overflow-hidden"
    >
      {props.entries.map((entry) => {
        const { workspaceId, slot } = entry;
        const inActive = workspaceId === props.activeWorkspaceId;
        const placement = inActive ? geometry.placements[slot.agent_id] : undefined;
        const version = wsMap[workspaceId]?.summary.metadata_version;
        return (
          <TerminalGridCell
            key={`${entry.key}:${version?.instance}:${version?.mount}`}
            entry={entry}
            props={props}
            placement={placement}
          />
        );
      })}

      {geometry.sashes.map((sash) => {
        const ctrl = sash.kind === "col" ? colResize : rowResize;
        const pct = Math.round(sash.ratio * 100);
        return (
          <SplitSash
            key={`sash-${sash.kind}`}
            axis={sash.kind}
            label={sash.kind === "col" ? "调整终端左右分屏比例" : "调整终端上下分屏比例"}
            valueNow={pct}
            valueMin={Math.round(sash.minRatio * 100)}
            valueMax={Math.round(sash.maxRatio * 100)}
            valueText={`${pct}%`}
            dragging={ctrl.dragging}
            badgeText={`${pct}%`}
            style={{ gridColumn: sash.gridColumn, gridRow: sash.gridRow }}
            onPointerDown={ctrl.handlePointerDown}
            onDoubleClick={ctrl.handleDoubleClick}
            onKeyDown={ctrl.handleKeyDown}
          />
        );
      })}
    </div>
  );
}
