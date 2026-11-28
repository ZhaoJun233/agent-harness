import { useCallback, useState } from "react";
import type { useHarnessActions } from "../hooks/useHarnessActions";
import type { HarnessStateResult } from "../hooks/useHarnessState";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import { isSlotBusy, SLOT_IDS } from "../hooks/useWorkbenchLayout";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import { useWorkbenchShortcuts } from "../hooks/useWorkbenchShortcuts";
import { useWorkspaceFiles } from "../hooks/useWorkspaceFiles";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import type { AgentSlotState, TaskSpec } from "../types/protocol";
import { RightInspectorPanel } from "./RightInspectorPanel";
import { TerminalWorkspace } from "./TerminalWorkspace";
import { Toolbar } from "./Toolbar";
import { WorkbenchModals } from "./WorkbenchModals";
import { WorkspaceFilesTab } from "./WorkspaceFilesTab";
import { WorkspaceSidebar } from "./WorkspaceSidebar";

export interface WorkbenchShellProps {
  readonly state: HarnessStateResult;
  readonly actions: ReturnType<typeof useHarnessActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
  readonly aliases: Readonly<Record<string, string>>;
  readonly onSetAlias: (agentId: string, name: string) => void;
  readonly onClearAlias: (agentId: string) => void;
  readonly visibleSlots: readonly AgentSlotState[];
  readonly minPaneCount: number;
  readonly effectivePaneCount: number;
  readonly diffTarget: DiffDrawerTarget | null;
}

function computeModalBusy(actions: ReturnType<typeof useHarnessActions>): boolean {
  if (actions.isBusy("create-task") || actions.isBusy("switch-workspace")) return true;
  return Array.from(actions.busyKeys).some((k) => k.startsWith("retry-"));
}

export function WorkbenchShell(props: WorkbenchShellProps) {
  const { state, actions, prefs, theme, layout, aliases, visibleSlots } = props;
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const currentRepo = state.workspace?.repo_root ?? null;
  const workspaceFiles = useWorkspaceFiles({
    repoRoot: currentRepo,
    active: layout.prefs.rightPanelOpen && layout.prefs.activeInspectorTab === "files",
  });

  const toggleSidebar = useCallback(
    () => layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen })),
    [layout],
  );
  const toggleRightPanel = useCallback(
    () => layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: !prev.rightPanelOpen })),
    [layout],
  );

  const modalBusy = computeModalBusy(actions);

  useWorkbenchShortcuts({
    hasOpenContextMenu: contextMenuOpen,
    isRenaming: prefs.renameTarget !== null,
    hasSecurityModal: state.approvals.length > 0 || state.closeGuard.closeConfirmOpen,
    hasNonSecurityModal: prefs.taskFormMode !== null || prefs.pickerOpen,
    modalBusy,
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
  const effectiveAutoFix = state.orchestratorRunning ? state.autoFixEnabled : prefs.autoFix;
  const canStartManual =
    !state.orchestratorRunning &&
    selectedPresetAvailable &&
    (prefs.selectedPreset !== "custom" || prefs.customCmd.trim().length > 0);
  const activeSlotCount = visibleSlots.filter(isSlotBusy).length;

  const startManual = (id: string) =>
    void actions.startManualAgent(
      id,
      prefs.selectedPreset,
      prefs.customCmd,
      Boolean(state.workspace?.is_git_repo),
    );
  const commitRename = (agentId: string, nextName: string) => {
    props.onSetAlias(agentId, nextName);
    prefs.cancelRename();
  };
  const openAgentTab = (tab: "files" | "diff", slot: AgentSlotState) => {
    if (tab === "files") {
      workspaceFiles.setSourceWorktreeId(slot.worktree_id ?? null);
    }
    layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: true, activeInspectorTab: tab }));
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

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <Toolbar
        workspace={state.workspace}
        presets={state.presets}
        selectedPreset={prefs.selectedPreset}
        selectedPresetAvailable={selectedPresetAvailable}
        customCmd={prefs.customCmd}
        paneCount={props.effectivePaneCount}
        minPaneCount={props.minPaneCount}
        activeSlotCount={activeSlotCount}
        autoFix={effectiveAutoFix}
        orchestratorRunning={state.orchestratorRunning}
        hasActiveWork={state.hasActiveWork}
        wsStatus={state.wsStatus}
        hasAnyBusy={actions.hasAnyBusy}
        stoppingOrchestrator={actions.isBusy("orchestrator-stop")}
        sidebarOpen={layout.prefs.sidebarOpen}
        rightPanelOpen={layout.prefs.rightPanelOpen}
        theme={theme}
        onToggleSidebar={toggleSidebar}
        onToggleRightPanel={toggleRightPanel}
        onSelectPreset={prefs.selectPreset}
        onCustomCmdChange={prefs.setCustomCmd}
        onPaneCountChange={(next) => prefs.setPaneCount(Math.max(next, props.minPaneCount))}
        onAutoFixChange={prefs.setAutoFix}
        onSwitchWorkspace={(root) => void actions.switchWorkspace(root)}
        onOpenPicker={() => prefs.setPickerOpen(true)}
        onStartAll={() =>
          void actions.startOrchestrator(
            SLOT_IDS.slice(0, props.effectivePaneCount),
            prefs.selectedPreset,
            prefs.customCmd,
            effectiveAutoFix,
          )
        }
        onStopAll={() => void actions.stopOrchestrator()}
      />

      <main className="flex min-h-0 flex-1 overflow-hidden">
        <WorkspaceSidebar
          layout={layout}
          workspace={state.workspace}
          slots={visibleSlots}
          tasks={state.tasks}
          aliases={aliases}
          focusedAgentId={prefs.focusedAgentId}
          renamingAgentId={
            prefs.renameTarget?.surface === "sidebar" ? prefs.renameTarget.agentId : null
          }
          busyKeys={actions.busyKeys}
          canStart={canStartManual}
          switchDisabled={state.hasActiveWork || actions.hasAnyBusy}
          onFocusAgent={prefs.setFocusedAgentId}
          onStartRename={(id) => prefs.startRename(id, "sidebar")}
          onCommitRename={commitRename}
          onCancelRename={prefs.cancelRename}
          onResetAlias={props.onClearAlias}
          onBrowseFiles={(slot) => openAgentTab("files", slot)}
          onInspectDiff={(slot) => openAgentTab("diff", slot)}
          onStartAgent={startManual}
          onKillAgent={(id) => void actions.killAgent(id)}
          onSwitchWorkspace={(root) => void actions.switchWorkspace(root)}
          onNewTask={() => prefs.setTaskFormMode({ kind: "create" })}
          onDeleteTask={(id) => void actions.deleteTask(id)}
          onRetryTask={(task) => prefs.setTaskFormMode({ kind: "retry", task })}
          onInspectTask={openTaskTab}
          onMenuOpenChange={setContextMenuOpen}
        />

        <TerminalWorkspace
          currentRepo={currentRepo}
          slots={visibleSlots}
          aliases={aliases}
          layout={layout}
          focusedAgentId={prefs.focusedAgentId}
          expandedAgentId={prefs.expandedAgentId}
          renamingAgentId={
            prefs.renameTarget?.surface === "terminal" ? prefs.renameTarget.agentId : null
          }
          busyKeys={actions.busyKeys}
          canStartManual={canStartManual}
          xtermTheme={theme.xtermTheme}
          onFocusAgent={prefs.setFocusedAgentId}
          onToggleExpandPane={prefs.toggleExpandPane}
          onStartRename={(id) => prefs.startRename(id, "terminal")}
          onCommitRename={commitRename}
          onCancelRename={prefs.cancelRename}
          onRegisterWriter={prefs.registerWriter}
          onStartManual={startManual}
          onKill={(id) => void actions.killAgent(id)}
          onInspect={(slot) => openAgentTab("diff", slot)}
        />

        <RightInspectorPanel
          open={layout.prefs.rightPanelOpen}
          width={layout.prefs.rightPanelWidth}
          activeTab={layout.prefs.activeInspectorTab}
          target={props.diffTarget}
          targetBranch={state.workspace?.branch ?? null}
          aliases={aliases}
          filesTabContent={
            <WorkspaceFilesTab
              files={workspaceFiles}
              slots={visibleSlots}
              tasks={state.tasks}
              aliases={aliases}
              compact={layout.prefs.rightPanelWidth < 520}
              onInsertToTerminal={prefs.insertPathToTerminal}
            />
          }
          onChangeWidth={(w) => layout.patchPrefs((prev) => ({ ...prev, rightPanelWidth: w }))}
          onChangeTab={(tab) => layout.patchPrefs((prev) => ({ ...prev, activeInspectorTab: tab }))}
          onClose={() => layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: false }))}
          onMutated={state.refreshAll}
        />
      </main>

      <WorkbenchModals state={state} actions={actions} prefs={prefs} aliases={aliases} />
    </div>
  );
}
