import type { ITheme } from "@xterm/xterm";
import { useEffect, useState } from "react";
import { useTerminalResidents } from "../hooks/terminalKeepAlive";
import { resolveRepoLayoutPrefs, SPLIT_RATIO_DEFAULT } from "../hooks/terminalSplitLayout";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import {
  clampTerminalFontSize,
  isSlotBusy,
  isSlotVisibleInWorkspace,
  SLOT_IDS,
} from "../hooks/useWorkbenchLayout";
import type { AgentOsProcess } from "../types/agentOs";
import type { AgentSlotState } from "../types/protocol";
import type { WorkspaceSlice } from "../types/workspaces";
import { SlotTabBar } from "./SlotTabBar";
import { TerminalSplitGrid } from "./TerminalSplitGrid";

const NARROW_WIDTH_BREAKPOINT = 1120;

export interface TerminalWorkspaceProps {
  readonly activeWorkspaceId: string | null;
  readonly activeRepoRoot?: string | null;
  readonly openSlotIds?: readonly string[];
  readonly workspaceOrder?: readonly string[];
  readonly workspacesById?: Readonly<Record<string, WorkspaceSlice>>;
  readonly slots: readonly AgentSlotState[];
  readonly processes?: readonly AgentOsProcess[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly aliasesByRepo?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly layout: LayoutPreferencesHandle;
  readonly focusedAgentId: string;
  readonly expandedAgentId: string | null;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly canStartManual: boolean;
  readonly xtermTheme: ITheme;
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
  readonly onAddSlot?: (agentId?: string) => void;
  readonly onHideSlot?: (agentId: string) => void;
  readonly onKillAndCloseSlot?: (agentId: string) => void;
}

export function TerminalWorkspace(props: TerminalWorkspaceProps) {
  const {
    activeWorkspaceId,
    workspaceOrder = [],
    workspacesById = {},
    slots,
    aliases,
    aliasesByRepo = {},
    layout,
    focusedAgentId,
    expandedAgentId,
  } = props;
  const { prefs, patchPrefs, patchRepoPrefs } = layout;
  const [isNarrow, setIsNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth < NARROW_WIDTH_BREAKPOINT,
  );
  const [closePromptAgentId, setClosePromptAgentId] = useState<string | null>(null);
  useEffect(() => {
    const onResize = (): void => setIsNarrow(window.innerWidth < NARROW_WIDTH_BREAKPOINT);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const activeRepoRoot =
    props.activeRepoRoot ??
    (activeWorkspaceId ? (workspacesById[activeWorkspaceId]?.summary.repo_root ?? null) : null);
  const targetRepo = activeRepoRoot ?? activeWorkspaceId ?? "__default__";
  const repoPrefs = resolveRepoLayoutPrefs(prefs.byRepo, activeRepoRoot, slots.length || 2);
  const openSlotSet = new Set(props.openSlotIds ?? repoPrefs.openSlotIds);
  const closedSlotIds = SLOT_IDS.filter((id) => !openSlotSet.has(id));

  const rawVisibleIds = slots
    .filter((slot) =>
      isSlotVisibleInWorkspace(slot.agent_id, {
        viewMode: prefs.viewMode,
        expandedAgentId,
        focusedAgentId,
        forceTabs: isNarrow,
      }),
    )
    .map((slot) => slot.agent_id);
  const focusedVisibleIdx = rawVisibleIds.indexOf(focusedAgentId);
  const visibleSlotIds =
    rawVisibleIds.length > 4 && focusedVisibleIdx >= 4
      ? [...rawVisibleIds.slice(0, 3), focusedAgentId]
      : rawVisibleIds;

  useEffect(() => {
    if (!closePromptAgentId) return;
    const match = slots.find((s) => s.agent_id === closePromptAgentId);
    if (!match || !isSlotBusy(match) || !visibleSlotIds.includes(closePromptAgentId)) {
      setClosePromptAgentId(null);
    }
  }, [closePromptAgentId, slots, visibleSlotIds]);

  const hideSlotDirect = (agentId: string): void => {
    if (props.onHideSlot) {
      props.onHideSlot(agentId);
      return;
    }
    const next = repoPrefs.openSlotIds.filter((id) => id !== agentId);
    if (next.length === 0) patchPrefs((prev) => ({ ...prev, terminalOpen: false }));
    else patchRepoPrefs(targetRepo, { openSlotIds: next });
  };

  const handleRequestCloseSlot = (agentId: string): void => {
    const slot = slots.find((s) => s.agent_id === agentId);
    if (slot && isSlotBusy(slot)) {
      props.onFocusAgent(agentId);
      setClosePromptAgentId(agentId);
      return;
    }
    setClosePromptAgentId(null);
    hideSlotDirect(agentId);
  };

  const { entries, release } = useTerminalResidents(
    workspaceOrder,
    activeWorkspaceId,
    slots,
    workspacesById,
    prefs.terminalOpen,
  );
  const processesById = props.processes
    ? Object.fromEntries(props.processes.map((p) => [p.process_id, p]))
    : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <SlotTabBar
        slots={slots}
        aliases={aliases}
        focusedAgentId={focusedAgentId}
        viewMode={prefs.viewMode}
        isNarrow={isNarrow}
        fontSize={prefs.terminalFontSize}
        closedSlotIds={closedSlotIds}
        splitDirection={repoPrefs.splitDirection}
        threePaneLayout={repoPrefs.threePaneLayout}
        visiblePaneCount={visibleSlotIds.length}
        onSelectSlot={props.onFocusAgent}
        onAddSlot={
          props.onAddSlot ??
          (() => {
            const candidate = closedSlotIds[0];
            if (candidate) patchRepoPrefs(targetRepo, { openSlotIds: [...openSlotSet, candidate] });
          })
        }
        onCloseSlot={handleRequestCloseSlot}
        onToggleSplitDirection={() =>
          patchRepoPrefs(targetRepo, {
            splitDirection: repoPrefs.splitDirection === "vertical" ? "horizontal" : "vertical",
          })
        }
        onToggleThreePaneLayout={() =>
          patchRepoPrefs(targetRepo, {
            threePaneLayout: repoPrefs.threePaneLayout === "top-main" ? "left-main" : "top-main",
          })
        }
        onToggleViewMode={() =>
          patchPrefs((prev) => ({ ...prev, viewMode: prev.viewMode === "tabs" ? "grid" : "tabs" }))
        }
        onFontSizeDelta={(delta) =>
          patchPrefs((prev) => ({
            ...prev,
            terminalFontSize: clampTerminalFontSize(prev.terminalFontSize + delta),
          }))
        }
      />

      <TerminalSplitGrid
        entries={entries}
        visibleSlotIds={visibleSlotIds}
        activeWorkspaceId={activeWorkspaceId}
        workspacesById={workspacesById}
        processesById={processesById}
        aliases={aliases}
        aliasesByRepo={aliasesByRepo}
        repoPrefs={repoPrefs}
        focusedAgentId={focusedAgentId}
        expandedAgentId={expandedAgentId}
        renamingAgentId={props.renamingAgentId}
        busyKeys={props.busyKeys}
        canStartManual={props.canStartManual}
        xtermTheme={props.xtermTheme}
        fontSize={prefs.terminalFontSize}
        closePromptAgentId={closePromptAgentId}
        onFocusAgent={props.onFocusAgent}
        onToggleExpandPane={props.onToggleExpandPane}
        onStartRename={props.onStartRename}
        onCommitRename={props.onCommitRename}
        onCancelRename={props.onCancelRename}
        onRegisterWriter={props.onRegisterWriter}
        onStartManual={props.onStartManual}
        onKill={props.onKill}
        onInspect={props.onInspect}
        onInspectProcess={props.onInspectProcess}
        onMessageProcess={props.onMessageProcess}
        onRequestCloseSlot={handleRequestCloseSlot}
        onConfirmHideSlot={(id) => {
          setClosePromptAgentId(null);
          hideSlotDirect(id);
        }}
        onConfirmKillSlot={(id) => {
          setClosePromptAgentId(null);
          release(id);
          if (props.onKillAndCloseSlot) props.onKillAndCloseSlot(id);
          else {
            props.onKill(id);
            hideSlotDirect(id);
          }
        }}
        onCancelClosePrompt={() => setClosePromptAgentId(null)}
        onCommitRatio={(axis, ratio) =>
          patchRepoPrefs(targetRepo, axis === "col" ? { colRatio: ratio } : { rowRatio: ratio })
        }
        onResetRatio={(axis) =>
          patchRepoPrefs(
            targetRepo,
            axis === "col" ? { colRatio: SPLIT_RATIO_DEFAULT } : { rowRatio: SPLIT_RATIO_DEFAULT },
          )
        }
      />
    </div>
  );
}
