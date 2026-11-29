import { useCallback, useMemo, useState } from "react";
import type { AgentSlotState, TaskSpec } from "../types/protocol";
import type { WorkspaceSummary } from "../types/workspaces";
import type { useHarnessActions } from "./useHarnessActions";
import type { HarnessStateResult } from "./useHarnessState";
import type { LayoutPreferencesHandle } from "./useLayoutPreferences";
import type { ThemePreferenceState } from "./useThemePreference";
import { isSlotBusy } from "./useWorkbenchLayout";
import type { WorkbenchSessionPrefs } from "./useWorkbenchSessionPrefs";
import { useWorkbenchShortcuts } from "./useWorkbenchShortcuts";
import { useWorkspaceFiles } from "./useWorkspaceFiles";

interface ControllerOptions {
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
  const { state, actions, prefs, theme, layout, visibleSlots, onSetAlias } = opts;
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const currentRepo = state.workspace?.repo_root ?? null;
  const workspaceFiles = useWorkspaceFiles({
    workspaceId: state.activeWorkspaceId,
    repoRoot: currentRepo,
    active: layout.prefs.rightPanelOpen && layout.prefs.activeInspectorTab === "files",
  });

  const workspaceSummaries = useMemo(
    (): readonly WorkspaceSummary[] =>
      state.workspaceOrder
        .map((id) => state.workspacesById[id]?.summary)
        .filter((item): item is WorkspaceSummary => item !== undefined),
    [state.workspaceOrder, state.workspacesById],
  );

  const toggleSidebar = useCallback(
    () => layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen })),
    [layout],
  );
  const toggleRightPanel = useCallback(
    () => layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: !prev.rightPanelOpen })),
    [layout],
  );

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
      prefs.startRename(prefs.focusedAgentId, layout.prefs.sidebarOpen ? "sidebar" : "terminal"),
    onCloseContextMenu: () => setContextMenuOpen(false),
    onCancelRename: prefs.cancelRename,
    onCloseModals: () => {
      prefs.setTaskFormMode(null);
      prefs.setPickerOpen(false);
    },
    onCloseRightPanel: () => layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: false })),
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

  const focusWorkspaceAgent = (wsId: string, agentId: string): void => {
    if (wsId === state.activeWorkspaceId) {
      prefs.setFocusedAgentId(agentId);
      return;
    }
    prefs.queueWorkspaceTransition({ targetWsId: wsId, agentId });
    void actions.focusWorkspace(wsId);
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
      prefs.startRename(agentId, "sidebar");
      return;
    }
    prefs.queueWorkspaceTransition({
      targetWsId: wsId,
      agentId,
      renameTarget: { agentId, surface: "sidebar" },
    });
    void actions.focusWorkspace(wsId);
  };
  const commitRename = (agentId: string, nextName: string, targetRepoRoot?: string | null) => {
    onSetAlias(agentId, nextName, targetRepoRoot);
    prefs.cancelRename();
  };
  const openAgentTab = (tab: "files" | "diff", slot: AgentSlotState, wsId?: string) => {
    layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: true, activeInspectorTab: tab }));
    if (wsId && wsId !== state.activeWorkspaceId) {
      if (tab === "files") workspaceFiles.setPendingSourceWorktree(wsId, slot.worktree_id ?? null);
      prefs.queueWorkspaceTransition({
        targetWsId: wsId,
        agentId: slot.agent_id,
        inspectorRef: { kind: "agent", agentId: slot.agent_id },
      });
      void actions.focusWorkspace(wsId);
      return;
    }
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
    workspaceSummaries,
    selectedPresetAvailable,
    presetReady,
    effectiveAutoFix,
    canStartManual,
    activeSlotCount,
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
