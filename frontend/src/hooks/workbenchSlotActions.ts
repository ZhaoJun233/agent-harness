import type { AgentSlotState, TaskSpec } from "../types/protocol";
import type { InspectorPanelPrefs } from "./useInspectorPanelPrefs";
import type { LayoutPreferencesHandle } from "./useLayoutPreferences";
import type { useLockbayActions } from "./useLockbayActions";
import type { LockbayStateResult } from "./useLockbayState";
import type { WorkbenchPaneLayout } from "./useWorkbenchPaneLayout";
import type { WorkbenchSessionPrefs } from "./useWorkbenchSessionPrefs";
import type { WorkspaceFilesHandle } from "./useWorkspaceFiles";
import type { useWorkspaceNavigation } from "./useWorkspaceNavigation";

export function computeModalBusy(
  actions: ReturnType<typeof useLockbayActions>,
  activeWsId: string | null,
): boolean {
  if (actions.isBusy("open-workspace") || actions.isScopedBusy("create-task")) return true;
  return activeWsId
    ? Array.from(actions.busyKeys).some((k) => k.startsWith(`${activeWsId}:retry-`))
    : false;
}

export function resolveMaximizeTarget(
  region: "terminal" | "inspector",
  terminalOpen: boolean,
  rightPanelOpen: boolean,
): "terminal" | "inspector" | null {
  if (region === "inspector" && rightPanelOpen) return "inspector";
  if (terminalOpen) return "terminal";
  return rightPanelOpen ? "inspector" : null;
}

export function isInspectorTabActive(
  prefs: LayoutPreferencesHandle["prefs"],
  tab: "files" | "preview",
): boolean {
  return (
    prefs.rightPanelOpen &&
    prefs.openInspectorTabs.includes(tab) &&
    prefs.activeInspectorTab === tab
  );
}

export function focusForegroundApprovalDock(): void {
  const target =
    document.querySelector<HTMLElement>('[data-approval-dock-primary="true"]') ??
    document.querySelector<HTMLElement>("[data-approval-dock] input, [data-approval-dock] button");
  target?.focus();
}

export interface SlotActionDeps {
  readonly state: LockbayStateResult;
  readonly actions: ReturnType<typeof useLockbayActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly layout: LayoutPreferencesHandle;
  readonly pane: WorkbenchPaneLayout;
  readonly navigation: ReturnType<typeof useWorkspaceNavigation>;
  readonly inspectorPrefs: InspectorPanelPrefs;
  readonly workspaceFiles: WorkspaceFilesHandle;
  readonly openSlotIds: readonly string[];
  readonly onSetAlias: (agentId: string, name: string, targetRepoRoot?: string | null) => void;
}

export function createWorkbenchSlotHandlers(deps: SlotActionDeps) {
  const {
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
  } = deps;
  const currentRepo = state.workspace?.repo_root ?? null;
  const focusManual = (agentId: string): void => {
    if (typeof prefs.focusManualAgent === "function") prefs.focusManualAgent(agentId);
    else prefs.setFocusedAgentId(agentId);
  };

  const focusWorkspaceAgent = (wsId: string, agentId: string): void => {
    if (!layout.prefs.terminalOpen || layout.prefs.stageMode === "chat") pane.openTerminalCanvas();
    if (wsId === state.activeWorkspaceId) {
      navigation.cancel();
      if (!openSlotIds.includes(agentId)) pane.openSlot(currentRepo, prefs.paneCount, agentId);
      focusManual(agentId);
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
    if (!layout.prefs.terminalOpen || layout.prefs.stageMode === "chat") pane.openTerminalCanvas();
    const targetSlice = state.workspacesById[wsId];
    const useWorktree = Boolean(targetSlice?.summary.is_git_repo);
    void actions.startManualAgent(id, prefs.selectedPreset, prefs.customCmd, useWorktree, wsId);
    if (wsId === state.activeWorkspaceId) {
      if (!openSlotIds.includes(id)) pane.openSlot(currentRepo, prefs.paneCount, id);
      focusManual(id);
      return;
    }
    focusWorkspaceAgent(wsId, id);
  };

  const addTerminalSlot = (agentId?: string): void => {
    navigation.cancel();
    const opened = pane.openSlot(currentRepo, prefs.paneCount, agentId);
    if (opened) {
      prefs.clearPreviewSlot();
      focusManual(opened);
    }
  };

  const hideTerminalSlot = (agentId: string): void => {
    const inRepo = openSlotIds.includes(agentId);
    if (prefs.previewSlotId === agentId && !inRepo) {
      prefs.clearPreviewSlot();
      return;
    }
    const remaining = pane.hideSlot(currentRepo, prefs.paneCount, agentId);
    if (prefs.previewSlotId === agentId) prefs.clearPreviewSlot();
    if (prefs.focusedAgentId === agentId && remaining[0]) prefs.setFocusedAgentId(remaining[0]);
  };

  const killAndCloseTerminalSlot = (agentId: string): void => {
    void actions.killAgent(agentId);
    hideTerminalSlot(agentId);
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
    inspectorPrefs.openTab(tab);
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
    inspectorPrefs.openTab(task.worktree_id ? "diff" : "log");
    prefs.setInspectorRef({ kind: "task", taskId: task.task_id });
  };

  return {
    focusWorkspaceAgent,
    startManual,
    startWorkspaceAgent,
    addTerminalSlot,
    hideTerminalSlot,
    killAndCloseTerminalSlot,
    startWorkspaceRename,
    commitRename,
    openAgentTab,
    openTaskTab,
  };
}
