import { useCallback, useEffect, useMemo, useState } from "react";
import type { StageMode } from "../types/agentOs";
import type { AgentSlotState, DesignAssets } from "../types/protocol";
import type { WorkspaceSummary } from "../types/workspaces";
import { useCodeEditor } from "./useCodeEditor";
import { useGlobalShortcuts } from "./useGlobalShortcuts";
import { useGoalSession } from "./useGoalSession";
import { useInspectorPanelPrefs } from "./useInspectorPanelPrefs";
import type { LayoutPreferencesHandle } from "./useLayoutPreferences";
import type { useLockbayActions } from "./useLockbayActions";
import type { LockbayStateResult } from "./useLockbayState";
import { usePreviewSession } from "./usePreviewSession";
import { useProcessTree } from "./useProcessTree";
import type { ThemePreferenceState } from "./useThemePreference";
import { isSlotBusy } from "./useWorkbenchLayout";
import { useWorkbenchPaneLayout } from "./useWorkbenchPaneLayout";
import type { WorkbenchSessionPrefs } from "./useWorkbenchSessionPrefs";
import { useWorkbenchShortcuts } from "./useWorkbenchShortcuts";
import { useWorkspaceFiles } from "./useWorkspaceFiles";
import type { useWorkspaceNavigation } from "./useWorkspaceNavigation";
import {
  computeModalBusy,
  createWorkbenchSlotHandlers,
  focusForegroundApprovalDock,
  isInspectorTabActive,
  resolveMaximizeTarget,
} from "./workbenchSlotActions";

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

export function useWorkbenchControllers(opts: ControllerOptions) {
  const { state, actions, prefs, theme, layout, visibleSlots, onSetAlias, navigation } = opts;
  const openSlotIds = opts.openSlotIds ?? visibleSlots.map((slot) => slot.agent_id);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [closeActiveEditorTabSeq, setCloseActiveEditorTabSeq] = useState(0);
  const [commandPaletteSeq, setCommandPaletteSeq] = useState(0);
  const currentRepo = state.workspace?.repo_root ?? null;

  const goalSession = useGoalSession({
    workspaceId: state.activeWorkspaceId,
    apiBaseUrl: state.apiBaseUrl,
  });
  const processTree = useProcessTree({
    workspaceId: state.activeWorkspaceId,
    goalId: goalSession.activeGoalId,
    apiBaseUrl: state.apiBaseUrl,
  });

  const workspaceFiles = useWorkspaceFiles({
    workspaceId: state.activeWorkspaceId,
    repoRoot: currentRepo,
    active: isInspectorTabActive(layout.prefs, "files"),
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
    active: isInspectorTabActive(layout.prefs, "preview"),
  });
  const openDesignTask = useCallback(
    (title: string, prompt: string, designAssets: DesignAssets) =>
      prefs.setTaskFormMode({
        kind: "create",
        initialTitle: title,
        initialPrompt: prompt,
        designAssets,
      }),
    [prefs],
  );
  const pane = useWorkbenchPaneLayout(layout);
  const inspectorPrefs = useInspectorPanelPrefs(layout, {
    onClosePreview: () => void previewSession.disconnect(),
    onClosedAll: pane.clearWideInspector,
  });
  const selectStageMode = useCallback(
    (mode: StageMode) =>
      layout.patchPrefs((p) => ({
        ...p,
        stageMode: mode,
        terminalOpen: mode === "chat" ? p.terminalOpen : true,
      })),
    [layout],
  );
  const toggleRail = useCallback(
    () => layout.patchPrefs((p) => ({ ...p, railOpen: !p.railOpen })),
    [layout],
  );

  const workspaceSummaries = useMemo(
    (): readonly WorkspaceSummary[] =>
      state.workspaceOrder
        .map((id) => state.workspacesById[id]?.summary)
        .filter((item): item is WorkspaceSummary => item !== undefined),
    [state.workspaceOrder, state.workspacesById],
  );

  const approvalInDock = layout.prefs.stageMode !== "cli";
  const focusApproval = useCallback((): void => {
    const targetWs = state.backgroundApprovals[0]?.workspaceId;
    if (targetWs) {
      pane.openTerminalCanvas();
      navigation.navigate(targetWs, "approval");
    } else focusForegroundApprovalDock();
  }, [navigation, pane, state.backgroundApprovals]);
  const hasSecurityModal =
    (!approvalInDock && state.approvals.length > 0) || state.closeGuard.closeConfirmOpen;
  useGlobalShortcuts({
    disabled: hasSecurityModal,
    onCommandPalette: () => setCommandPaletteSeq((seq) => seq + 1),
    onToggleSidebar: pane.toggleSidebar,
    onToggleInspector: pane.toggleRightPanel,
    onSelectStageMode: selectStageMode,
    onFocusApproval: focusApproval,
  });

  useWorkbenchShortcuts({
    hasOpenContextMenu: contextMenuOpen,
    isRenaming: prefs.renameTarget !== null,
    hasSecurityModal,
    hasNonSecurityModal: prefs.taskFormMode !== null || prefs.pickerOpen,
    modalBusy: computeModalBusy(actions, state.activeWorkspaceId),
    hasDesignSelection: previewSession.selection !== null,
    skipSidebarShortcut: true,
    onToggleSidebar: pane.toggleSidebar,
    onToggleTerminal: pane.toggleTerminal,
    onToggleRightPanel: pane.toggleRightPanel,
    onToggleMaximizeRegion: (region) => {
      const target = resolveMaximizeTarget(
        region,
        layout.prefs.terminalOpen,
        layout.prefs.rightPanelOpen,
      );
      if (target) pane.toggleMaximizeRegion(target);
    },
    onCloseActiveEditorTab: () => {
      if (isInspectorTabActive(layout.prefs, "files") && codeEditor.activeTab) {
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
    goalSession,
    processTree,
    stageMode: layout.prefs.stageMode,
    railOpen: layout.prefs.railOpen,
    commandPaletteSeq,
    selectStageMode,
    toggleRail,
    focusApproval,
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
