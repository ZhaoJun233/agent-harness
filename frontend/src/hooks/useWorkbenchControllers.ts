import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentSlotState, DesignAssets, TaskSpec } from "../types/protocol";
import type { WorkspaceSummary } from "../types/workspaces";
import { useCodeEditor } from "./useCodeEditor";
import type { useHarnessActions } from "./useHarnessActions";
import type { HarnessStateResult } from "./useHarnessState";
import {
  clampNumber,
  computeEffectiveRightPanelMax,
  type LayoutPreferencesHandle,
  resolveEffectiveRightPanelWidth,
  useViewportWidth,
} from "./useLayoutPreferences";
import { usePreviewSession } from "./usePreviewSession";
import type { ThemePreferenceState } from "./useThemePreference";
import { isSlotBusy } from "./useWorkbenchLayout";
import type { WorkbenchSessionPrefs } from "./useWorkbenchSessionPrefs";
import { useWorkbenchShortcuts } from "./useWorkbenchShortcuts";
import { useWorkspaceFiles } from "./useWorkspaceFiles";
import type { useWorkspaceNavigation } from "./useWorkspaceNavigation";

interface ControllerOptions {
  readonly navigation: ReturnType<typeof useWorkspaceNavigation>;
  readonly state: HarnessStateResult;
  readonly actions: ReturnType<typeof useHarnessActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
  readonly visibleSlots: readonly AgentSlotState[];
  readonly onSetAlias: (agentId: string, name: string, targetRepoRoot?: string | null) => void;
}

function computeModalBusy(
  actions: ReturnType<typeof useHarnessActions>,
  activeWsId: string | null,
): boolean {
  if (actions.isBusy("open-workspace") || actions.isScopedBusy("create-task")) return true;
  if (!activeWsId) return false;
  return Array.from(actions.busyKeys).some((k) => k.startsWith(`${activeWsId}:retry-`));
}

export function useWorkbenchControllers(opts: ControllerOptions) {
  const { state, actions, prefs, theme, layout, visibleSlots, onSetAlias, navigation } = opts;
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const currentRepo = state.workspace?.repo_root ?? null;
  const workspaceFiles = useWorkspaceFiles({
    workspaceId: state.activeWorkspaceId,
    repoRoot: currentRepo,
    active: layout.prefs.rightPanelOpen && layout.prefs.activeInspectorTab === "files",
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
    active: layout.prefs.rightPanelOpen && layout.prefs.activeInspectorTab === "preview",
  });
  const openDesignTask = useCallback(
    (title: string, prompt: string, designAssets: DesignAssets): void => {
      const initial = { initialTitle: title, initialPrompt: prompt, designAssets };
      prefs.setTaskFormMode({ kind: "create", ...initial });
    },
    [prefs],
  );
  const [wideInspector, setWideInspector] = useState(false);
  const viewportWidth = useViewportWidth();
  const toggleWideInspector = useCallback((): void => {
    setWideInspector((prev) => !prev);
  }, []);
  const effectiveSidebarOpen = wideInspector ? false : layout.prefs.sidebarOpen;
  const effectiveRightPanelWidth = resolveEffectiveRightPanelWidth(
    viewportWidth,
    wideInspector,
    layout.prefs,
  );

  const workspaceSummaries = useMemo(
    (): readonly WorkspaceSummary[] =>
      state.workspaceOrder
        .map((id) => state.workspacesById[id]?.summary)
        .filter((item): item is WorkspaceSummary => item !== undefined),
    [state.workspaceOrder, state.workspacesById],
  );

  const toggleSidebar = useCallback((): void => {
    if (wideInspector) {
      setWideInspector(false);
      layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: true }));
      return;
    }
    layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen }));
  }, [layout, wideInspector]);

  const toggleRightPanel = useCallback((): void => {
    if (layout.prefs.rightPanelOpen) setWideInspector(false);
    layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: !prev.rightPanelOpen }));
  }, [layout]);

  const changeRightPanelWidth = useCallback(
    (nextWidth: number): void => {
      setWideInspector(false);
      layout.patchPrefs((prev) => {
        const leftWidth = prev.sidebarOpen ? prev.sidebarWidth : 0;
        const maxRight = computeEffectiveRightPanelMax(viewportWidth, leftWidth);
        return {
          ...prev,
          rightPanelWidth: clampNumber(nextWidth, Math.min(320, maxRight), maxRight),
        };
      });
    },
    [layout, viewportWidth],
  );

  const closeRightPanel = useCallback((): void => {
    setWideInspector(false);
    layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: false }));
  }, [layout]);

  useWorkbenchShortcuts({
    hasOpenContextMenu: contextMenuOpen,
    isRenaming: prefs.renameTarget !== null,
    hasSecurityModal: state.approvals.length > 0 || state.closeGuard.closeConfirmOpen,
    hasNonSecurityModal: prefs.taskFormMode !== null || prefs.pickerOpen,
    modalBusy: computeModalBusy(actions, state.activeWorkspaceId),
    isRightPanelOpen: layout.prefs.rightPanelOpen,
    onToggleSidebar: toggleSidebar,
    onToggleRightPanel: toggleRightPanel,
    onCycleTheme: theme.cycleTheme,
    onStartRenameFocused: () =>
      prefs.startRename(prefs.focusedAgentId, effectiveSidebarOpen ? "sidebar" : "terminal"),
    onCloseContextMenu: () => setContextMenuOpen(false),
    onCancelRename: prefs.cancelRename,
    onCloseModals: () => {
      prefs.setTaskFormMode(null);
      prefs.setPickerOpen(false);
    },
    onCloseRightPanel: closeRightPanel,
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

  const focusWorkspaceAgent = (wsId: string, agentId: string): void => {
    if (wsId === state.activeWorkspaceId) {
      navigation.cancel();
      prefs.setFocusedAgentId(agentId);
      return;
    }
    navigation.navigate(wsId, () => prefs.revealAgent(agentId));
  };
  const startManual = (id: string) =>
    void actions.startManualAgent(
      id,
      prefs.selectedPreset,
      prefs.customCmd,
      Boolean(state.workspace?.is_git_repo),
    );
  const startWorkspaceAgent = (wsId: string, id: string): void => {
    const targetSlice = state.workspacesById[wsId];
    const useWorktree = Boolean(targetSlice?.summary.is_git_repo);
    void actions.startManualAgent(id, prefs.selectedPreset, prefs.customCmd, useWorktree, wsId);
    if (wsId !== state.activeWorkspaceId) focusWorkspaceAgent(wsId, id);
  };
  const startWorkspaceRename = (wsId: string, agentId: string): void => {
    if (wsId === state.activeWorkspaceId) {
      navigation.cancel();
      prefs.startRename(agentId, "sidebar");
      return;
    }
    navigation.navigate(wsId, () => {
      prefs.revealAgent(agentId);
      prefs.startRename(agentId, "sidebar");
    });
  };
  const commitRename = (agentId: string, nextName: string, targetRepoRoot?: string | null) => {
    onSetAlias(agentId, nextName, targetRepoRoot);
    prefs.cancelRename();
  };
  const openAgentTab = (tab: "files" | "diff", slot: AgentSlotState, wsId?: string) => {
    layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: true, activeInspectorTab: tab }));
    if (wsId && wsId !== state.activeWorkspaceId) {
      navigation.navigate(wsId, () => {
        prefs.revealAgent(slot.agent_id);
        if (tab === "files") workspaceFiles.setSourceWorktreeId(slot.worktree_id ?? null);
        prefs.setInspectorRef({ kind: "agent", agentId: slot.agent_id });
      });
      return;
    }
    navigation.cancel();
    if (tab === "files") workspaceFiles.setSourceWorktreeId(slot.worktree_id ?? null);
    prefs.setInspectorRef({ kind: "agent", agentId: slot.agent_id });
  };
  const openTaskTab = (task: TaskSpec) => {
    workspaceFiles.setSourceWorktreeId(task.worktree_id ?? null);
    layout.patchPrefs((prev) => ({
      ...prev,
      rightPanelOpen: true,
      activeInspectorTab: task.worktree_id ? "diff" : "log",
    }));
    prefs.setInspectorRef({ kind: "task", taskId: task.task_id });
  };

  return {
    workspaceFiles,
    codeEditor,
    previewSession,
    openDesignTask,
    wideInspector,
    effectiveSidebarOpen,
    effectiveRightPanelWidth,
    toggleWideInspector,
    changeRightPanelWidth,
    closeRightPanel,
    workspaceSummaries,
    selectedPresetAvailable,
    presetReady,
    effectiveAutoFix,
    canStartManual,
    activeSlotCount,
    focusedTerminalRunning,
    toggleSidebar,
    toggleRightPanel,
    setContextMenuOpen,
    focusWorkspaceAgent,
    startManual,
    startWorkspaceAgent,
    startWorkspaceRename,
    commitRename,
    openAgentTab,
    openTaskTab,
  };
}
