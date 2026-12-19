import { useCallback, useEffect, useMemo, useState } from "react";
import type { StageMode } from "../types/agentOs";
import type { DesignElementSelection, DesignNoteResponse } from "../types/designMode";
import type { AgentSlotState, DesignAssets } from "../types/protocol";
import type { WorkspaceSummary } from "../types/workspaces";
import { appendTextToNewGoalDraft, buildDesignGoalDraftSnippet } from "./designGoalDraft";
import { useCodeEditor } from "./useCodeEditor";
import { createGoalDraftStore } from "./useGoalDraft";
import { useGoalSession } from "./useGoalSession";
import { useInspectorPanelPrefs } from "./useInspectorPanelPrefs";
import type { LayoutPreferencesHandle } from "./useLayoutPreferences";
import type { useLockbayActions } from "./useLockbayActions";
import type { LockbayStateResult } from "./useLockbayState";
import { usePreviewSession } from "./usePreviewSession";
import { useProcessTree } from "./useProcessTree";
import { useSecondaryRoute } from "./useSecondaryRoute";
import { useSettingsDefaults } from "./useSettingsDefaults";
import { useShellShortcuts } from "./useShellShortcuts";
import type { ThemePreferenceState } from "./useThemePreference";
import { isSlotBusy } from "./useWorkbenchLayout";
import { useWorkbenchPaneLayout } from "./useWorkbenchPaneLayout";
import type { WorkbenchSessionPrefs } from "./useWorkbenchSessionPrefs";
import { useWorkspaceFiles } from "./useWorkspaceFiles";
import type { useWorkspaceNavigation } from "./useWorkspaceNavigation";
import { createWorkbenchSlotHandlers, isInspectorTabActive } from "./workbenchSlotActions";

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
  const currentRepo = state.workspace?.repo_root ?? null;

  const settings = useSettingsDefaults(state.apiBaseUrl, state.activeWorkspaceId);
  const [goalDraftStore] = useState(createGoalDraftStore);
  const goalSession = useGoalSession({
    workspaceIds: state.workspaceOrder,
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
  const sendDesignToGoalDraft = useCallback(
    (res: DesignNoteResponse, selection: DesignElementSelection, userNote: string) => {
      const wsId = state.activeWorkspaceId;
      if (!wsId) return;
      const snippet = buildDesignGoalDraftSnippet(selection, userNote, res);
      appendTextToNewGoalDraft(
        goalDraftStore,
        wsId,
        snippet,
        goalSession.agentOsPresets,
        settings.base,
      );
      goalSession.startNewChat();
      if (layout.prefs.stageMode === "cli") {
        layout.patchPrefs((p) => ({ ...p, stageMode: "chat" }));
      }
    },
    [goalDraftStore, goalSession, layout, settings.base, state.activeWorkspaceId],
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

  const route = useSecondaryRoute({
    stageMode: layout.prefs.stageMode,
    selectStageMode,
    navigation,
    workspaceId: state.activeWorkspaceId,
    foregroundPending: state.approvals.length + processTree.asks.length > 0,
    backgroundId: state.backgroundApprovals[0]?.workspaceId,
  });
  const shortcuts = useShellShortcuts({
    state,
    actions,
    prefs,
    layout,
    theme,
    pane,
    codeEditor,
    previewSession,
    route,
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
    settings,
    goalDraftStore,
    goalSession,
    processTree,
    stageMode: layout.prefs.stageMode,
    railOpen: layout.prefs.railOpen,
    ...shortcuts,
    selectStageMode: route.selectStageMode,
    toggleRail,
    route,
    workspaceFiles,
    codeEditor,
    previewSession,
    openDesignTask,
    sendDesignToGoalDraft,
    pane,
    inspectorPrefs,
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
    ...slotHandlers,
  };
}
