import type { ITheme } from "@xterm/xterm";
import { useEffect, useState } from "react";
import {
  type MountedTerminalEntry,
  reconcileMountedTerminalKeys,
  resolveMountedEntries,
  sameTerminalKeyList,
} from "../hooks/terminalKeepAlive";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import { clampTerminalFontSize, isSlotVisibleInWorkspace } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState } from "../types/protocol";
import { makeBusyKey, type WorkspaceSlice } from "../types/workspaces";
import { SlotTabBar } from "./SlotTabBar";
import { TerminalPane } from "./TerminalPane";

export { reconcileMountedTerminalKeys };

const NARROW_WIDTH_BREAKPOINT = 1120;

export interface TerminalWorkspaceProps {
  readonly activeWorkspaceId: string | null;
  readonly workspaceOrder?: readonly string[];
  readonly workspacesById?: Readonly<Record<string, WorkspaceSlice>>;
  readonly slots: readonly AgentSlotState[];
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
}

function resolveEntryAliases(
  inActiveWorkspace: boolean,
  workspaceId: string,
  activeAliases: Readonly<Record<string, string>>,
  workspacesById: Readonly<Record<string, WorkspaceSlice>>,
  aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Readonly<Record<string, string>> {
  if (inActiveWorkspace) return activeAliases;
  const repo = workspacesById[workspaceId]?.summary.repo_root;
  if (!repo || !Object.hasOwn(aliasesByRepo, repo)) return {};
  return aliasesByRepo[repo] ?? {};
}

function MountedPaneWrapper(opts: {
  readonly entry: MountedTerminalEntry;
  readonly props: TerminalWorkspaceProps;
  readonly isNarrow: boolean;
}) {
  const { entry, props, isNarrow } = opts;
  const { workspaceId, slot } = entry;
  const {
    activeWorkspaceId,
    workspacesById = {},
    aliases,
    aliasesByRepo = {},
    layout,
    focusedAgentId,
    expandedAgentId,
  } = props;
  const inActive = workspaceId === activeWorkspaceId;
  const isVisible =
    inActive &&
    props.slots.some((visible) => visible.agent_id === slot.agent_id) &&
    isSlotVisibleInWorkspace(slot.agent_id, {
      viewMode: layout.prefs.viewMode,
      expandedAgentId,
      focusedAgentId,
      forceTabs: isNarrow,
    });
  const slotAliases = resolveEntryAliases(
    inActive,
    workspaceId,
    aliases,
    workspacesById,
    aliasesByRepo,
  );
  const hasAlias = Boolean(slotAliases[slot.agent_id]);
  const displayName = resolveAgentDisplayName(slot.agent_id, slotAliases);
  const busy =
    props.busyKeys.has(makeBusyKey(workspaceId, `start-${slot.agent_id}`)) ||
    props.busyKeys.has(makeBusyKey(workspaceId, `kill-${slot.agent_id}`));

  return (
    <div
      data-workspace-id={workspaceId}
      data-slot-id={slot.agent_id}
      ref={(el) => {
        if (el) el.inert = !isVisible;
      }}
      className={isVisible ? "flex h-full min-h-0 w-full flex-col" : "hidden"}
    >
      <TerminalPane
        workspaceId={workspaceId}
        slot={slot}
        displayName={displayName}
        isAlias={hasAlias}
        isFocused={inActive && focusedAgentId === slot.agent_id}
        isExpanded={inActive && expandedAgentId === slot.agent_id}
        editing={inActive && props.renamingAgentId === slot.agent_id}
        busy={busy}
        canStart={props.canStartManual}
        xtermTheme={props.xtermTheme}
        fontSize={layout.prefs.terminalFontSize}
        onFocus={props.onFocusAgent}
        onToggleExpand={props.onToggleExpandPane}
        onStartRename={props.onStartRename}
        onCommitRename={props.onCommitRename}
        onCancelRename={props.onCancelRename}
        onRegisterWriter={props.onRegisterWriter}
        onStartManual={props.onStartManual}
        onKill={props.onKill}
        onInspect={props.onInspect}
      />
    </div>
  );
}

export function TerminalWorkspace(props: TerminalWorkspaceProps) {
  const {
    activeWorkspaceId,
    workspaceOrder = [],
    workspacesById = {},
    slots,
    aliases,
    layout,
    focusedAgentId,
    expandedAgentId,
  } = props;
  const { prefs, patchPrefs } = layout;
  const [isNarrow, setIsNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth < NARROW_WIDTH_BREAKPOINT,
  );
  const [mountedKeys, setMountedKeys] = useState<readonly string[]>(() =>
    reconcileMountedTerminalKeys([], workspaceOrder, activeWorkspaceId, slots, workspacesById),
  );

  useEffect(() => {
    const onResize = (): void => setIsNarrow(window.innerWidth < NARROW_WIDTH_BREAKPOINT);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const effectiveKeys = reconcileMountedTerminalKeys(
    mountedKeys,
    workspaceOrder,
    activeWorkspaceId,
    slots,
    workspacesById,
  );

  useEffect(() => {
    if (!sameTerminalKeyList(mountedKeys, effectiveKeys)) {
      setMountedKeys(effectiveKeys);
    }
  }, [effectiveKeys, mountedKeys]);

  const entries = resolveMountedEntries(effectiveKeys, activeWorkspaceId, slots, workspacesById);
  const isSingleVisible =
    isNarrow || prefs.viewMode === "tabs" || expandedAgentId !== null || slots.length <= 1;
  const gridClass = isSingleVisible ? "grid-cols-1 grid-rows-1" : "grid-cols-2 auto-rows-fr";

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <SlotTabBar
        slots={slots}
        aliases={aliases}
        focusedAgentId={focusedAgentId}
        viewMode={prefs.viewMode}
        isNarrow={isNarrow}
        fontSize={prefs.terminalFontSize}
        onSelectSlot={props.onFocusAgent}
        onToggleViewMode={() =>
          patchPrefs((prev) => ({
            ...prev,
            viewMode: prev.viewMode === "tabs" ? "grid" : "tabs",
          }))
        }
        onFontSizeDelta={(delta) =>
          patchPrefs((prev) => ({
            ...prev,
            terminalFontSize: clampTerminalFontSize(prev.terminalFontSize + delta),
          }))
        }
      />

      <div className={`grid min-h-0 flex-1 gap-2 p-2 ${gridClass}`}>
        {entries.map((entry) => (
          <MountedPaneWrapper key={entry.key} entry={entry} props={props} isNarrow={isNarrow} />
        ))}
      </div>
    </div>
  );
}
