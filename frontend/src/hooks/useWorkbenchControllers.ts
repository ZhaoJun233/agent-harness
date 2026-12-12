import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentSlotState, DesignAssets } from "../types/protocol";
import type { WorkspaceSummary } from "../types/workspaces";
import { useCodeEditor } from "./useCodeEditor";
import { useInspectorPanelPrefs } from "./useInspectorPanelPrefs";
import type { LayoutPreferencesHandle } from "./useLayoutPreferences";
import type { useLockbayActions } from "./useLockbayActions";
import type { LockbayStateResult } from "./useLockbayState";
import { usePreviewSession } from "./usePreviewSession";
import type { ThemePreferenceState } from "./useThemePreference";
import { isSlotBusy } from "./useWorkbenchLayout";
import { useWorkbenchPaneLayout } from "./useWorkbenchPaneLayout";
import type { WorkbenchSessionPrefs } from "./useWorkbenchSessionPrefs";
import { useWorkbenchShortcuts } from "./useWorkbenchShortcuts";
import { useWorkspaceFiles } from "./useWorkspaceFiles";
import type { useWorkspaceNavigation } from "./useWorkspaceNavigation";
import { createWorkbenchSlotHandlers } from "./workbenchSlotActions";

interface ControllerOptions {
  readonly navigation: ReturnType<typeof useWorkspaceNavigation>;
  readonly state: LockbayStateResult;
  readonly actions: ReturnType<typeof useLockbayActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
  readonly visibleSlots: readonly AgentSlotState[];
  readonly openSlotIds?: readonly string[];
  readonly onSetAlias: (agentId: string, name: string, targetRepoRoot?: string | null) => void;
}

function computeModalBusy(
  actions: ReturnType<typeof useLockbayActions>,
  activeWsId: string | null,
): boolean {
  if (actions.isBusy("open-workspace") || actions.isScopedBusy("create-task")) return true;
  if (!activeWsId) return false;
  return Array.from(actions.busyKeys).some((k) => k.startsWith(`${activeWsId}:retry-`));
}

export function useWorkbenchControllers(opts: ControllerOptions) {
  const { state, actions, prefs, theme, layout, visibleSlots, onSetAlias, navigation } = opts;
  const openSlotIds = opts.openSlotIds ?? visibleSlots.map((slot) => slot.agent_id);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [closeActiveEditorTabSeq, setCloseActiveEditorTabSeq] = useState(0);
  const currentRepo = state.workspace?.repo_root ?? null;
  const workspaceFiles = useWorkspaceFiles({
    workspaceId: state.activeWorkspaceId,
    repoRoot: currentRepo,
    active:
      layout.prefs.rightPanelOpen &&
      layout.prefs.openInspectorTabs.includes("files") &&
      layout.prefs.activeInspectorTab === "files",
  });
  const codeEditor = useCodeEditor({
    workspaceId: state.activeWorkspaceId,
    sourceWorktreeId: workspaceFiles.sourceWorktreeId,
    openWorkspaceIds: state.workspaceOrder,
  });
  useEffect(() => {
    state.setDirtyTabCount(codeEditor.totalDirtyCount);
  }, [codeEditor.totalDirtyCount, state.setDirtyTabCount]);
  useEffect(() => () => state.setDirtyTabCount(0), [state.setDirtyTabCount]);
  const previewSession = usePreviewSession({
    workspaceId: state.activeWorkspaceId,
    active:
      layout.prefs.rightPanelOpen &&
      layout.prefs.openInspectorTabs.includes("preview") &&
      layout.prefs.activeInspectorTab === "preview",
  });
  const openDesignTask = useCallback(
    (title: string, prompt: string, designAssets: DesignAssets): void => {
      const initial = { initialTitle: title, initialPrompt: prompt, designAssets };
      prefs.setTaskFormMode({ kind: "create", ...initial });
    },
    [prefs],
  );
  const pane = useWorkbenchPaneLayout(layout);
  const inspectorPrefs = useInspectorPanelPrefs(layout, {
    onClosePreview: () => void previewSession.disconnect(),
    onClosedAll: pane.clearWideInspector,
  });

  const workspaceSummaries = useMemo(
    (): readonly WorkspaceSummary[] =>
      state.workspaceOrder
        .map((id) => state.workspacesById[id]?.summary)
        .filter((item): item is WorkspaceSummary => item !== undefined),
    [state.workspaceOrder, state.workspacesById],
  );

  useWorkbenchShortcuts({
    hasOpenContextMenu: contextMenuOpen,
    isRenaming: prefs.renameTarget !== null,
    hasSecurityModal: state.approvals.length > 0 || state.closeGuard.closeConfirmOpen,
    hasNonSecurityModal: prefs.taskFormMode !== null || prefs.pickerOpen,
    modalBusy: computeModalBusy(actions, state.activeWorkspaceId),
    hasDesignSelection: previewSession.selection !== null,
    onToggleSidebar: pane.toggleSidebar,
    onToggleTerminal: pane.toggleTerminal,
    onToggleRightPanel: pane.toggleRightPanel,
    onToggleMaximizeRegion: (region) => {
      const target =
        region === "inspector" && layout.prefs.rightPanelOpen
          ? "inspector"
          : layout.prefs.terminalOpen
            ? "terminal"
            : layout.prefs.rightPanelOpen
              ? "inspector"
              : null;
      if (target) pane.toggleMaximizeRegion(target);
    },
    onCloseActiveEditorTab: () => {
      if (
        layout.prefs.rightPanelOpen &&
        layout.prefs.openInspectorTabs.includes("files") &&
        layout.prefs.activeInspectorTab === "files" &&
        codeEditor.activeTab
      ) {
        setCloseActiveEditorTabSeq((seq) => seq + 1);
      }
    },
    onClearDesignSelection: previewSession.clearSelection,
    onCycleTheme: theme.cycleTheme,
    onStartRenameFocused: () =>
      prefs.startRename(prefs.focusedAgentId, pane.effectiveSidebarOpen ? "sidebar" : "terminal"),
    onCloseContextMenu: () => setContextMenuOpen(false),
    onCancelRename: prefs.cancelRename,
    onCloseModals: () => {
      prefs.setTaskFormMode(null);
      prefs.setPickerOpen(false);
    },
  });

  const selectedPresetInfo = state.presets.find((item) => item.preset_id === prefs.selectedPreset);
  const selectedPresetAvailable =
    selectedPresetInfo?.available ?? prefs.selectedPreset === "custom";
  const presetReady =
    selectedPresetAvailable &&
    (prefs.selectedPreset !== "custom" || prefs.customCmd.trim().length > 0);
  const effectiveAutoFix = state.orchestratorRunning ? state.autoFixEnabled : prefs.autoFix;
  const canStartManual =
    state.activeWorkspaceId !== null && !state.orchestratorRunning && presetReady;
  const activeSlotCount = visibleSlots.filter(isSlotBusy).length;
  const focusedSlot = visibleSlots.find((s) => s.agent_id === prefs.focusedAgentId);
  const focusedTerminalRunning = focusedSlot !== undefined && isSlotBusy(focusedSlot);

  const slotHandlers = createWorkbenchSlotHandlers({
    state,
    actions,
    prefs,
    layout,
    pane,
    navigation,
    inspectorPrefs,
    workspaceFiles,
    openSlotIds,
    onSetAlias,
  });

  return {
    workspaceFiles,
    codeEditor,
    previewSession,
    openDesignTask,
    pane,
    inspectorPrefs,
    closeActiveEditorTabSeq,
    wideInspector: pane.wideInspector,
    effectiveSidebarOpen: pane.effectiveSidebarOpen,
    effectiveRightPanelWidth: pane.effectiveRightPanelWidth,
    toggleWideInspector: pane.toggleWideInspector,
    changeRightPanelWidth: pane.commitRightPanelWidth,
    closeRightPanel: pane.closeRightPanel,
    workspaceSummaries,
    selectedPresetAvailable,
    presetReady,
    effectiveAutoFix,
    canStartManual,
    activeSlotCount,
    focusedTerminalRunning,
    toggleSidebar: pane.toggleSidebar,
    toggleTerminal: pane.toggleTerminal,
    toggleRightPanel: pane.toggleRightPanel,
    setContextMenuOpen,
    ...slotHandlers,
  };
}
