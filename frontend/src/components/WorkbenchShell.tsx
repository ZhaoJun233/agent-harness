import type { useHarnessActions } from "../hooks/useHarnessActions";
import type { HarnessStateResult } from "../hooks/useHarnessState";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import { SLOT_IDS } from "../hooks/useWorkbenchLayout";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import type { AgentSlotState } from "../types/protocol";
import { PreviewBrowserTab } from "./PreviewBrowserTab";
import { RightInspectorPanel } from "./RightInspectorPanel";
import { TerminalWorkspace } from "./TerminalWorkspace";
import { Toolbar } from "./Toolbar";
import { WorkbenchModals } from "./WorkbenchModals";
import { useWorkspaceClosePrompt } from "./WorkspaceClosePrompt";
import { WorkspaceFilesTab } from "./WorkspaceFilesTab";
import { WorkspaceSidebar } from "./WorkspaceSidebar";

export interface WorkbenchShellProps {
  readonly state: HarnessStateResult;
  readonly actions: ReturnType<typeof useHarnessActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
  readonly aliases: Readonly<Record<string, string>>;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly onSetAlias: (agentId: string, name: string, targetRepoRoot?: string | null) => void;
  readonly onClearAlias: (agentId: string, targetRepoRoot?: string | null) => void;
  readonly visibleSlots: readonly AgentSlotState[];
  readonly minPaneCount: number;
  readonly effectivePaneCount: number;
  readonly diffTarget: DiffDrawerTarget | null;
}

export function WorkbenchShell(props: WorkbenchShellProps) {
  const { state, actions, prefs, theme, layout, aliases, visibleSlots } = props;
  const approvalAgent = state.approvals[0]?.agent_id;
  const canReveal =
    SLOT_IDS.some((id) => id === approvalAgent) ||
    state.agents.some((slot) => slot.agent_id === approvalAgent);
  const navigation = useWorkspaceNavigation(
    state.activeWorkspaceId,
    actions.focusWorkspace,
    actions.retainFocus,
    {
      agentId: approvalAgent,
      canReveal,
      pending: Boolean(
        state.activeWorkspaceId &&
          state.workspacesById[state.activeWorkspaceId]?.summary.pending_approvals,
      ),
    },
    prefs.revealAgent,
  );
  const ctrl = useWorkbenchControllers({
    navigation,
    state,
    actions,
    prefs,
    theme,
    layout,
    visibleSlots,
    onSetAlias: props.onSetAlias,
  });

  const close = useWorkspaceClosePrompt(
    ctrl.codeEditor,
    actions.closeWorkspace,
    (id) => state.workspacesById[id]?.summary.repo_root,
  );
  const openWorkspace = (root: string) => {
    navigation.clearArrival();
    return actions.openWorkspace(root);
  };
  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <Toolbar
        workspace={state.workspace}
        workspaces={ctrl.workspaceSummaries}
        recentWorkspaces={state.recentWorkspaces}
        backgroundApprovals={state.backgroundApprovals}
        presets={state.presets}
        selectedPreset={prefs.selectedPreset}
        selectedPresetAvailable={ctrl.selectedPresetAvailable}
        customCmd={prefs.customCmd}
        paneCount={props.effectivePaneCount}
        minPaneCount={props.minPaneCount}
        activeSlotCount={ctrl.activeSlotCount}
        autoFix={ctrl.effectiveAutoFix}
        orchestratorRunning={state.orchestratorRunning}
        hasActiveWork={state.hasActiveWork}
        wsStatus={state.wsStatus}
        hasAnyBusy={actions.hasActiveWorkspaceBusy}
        openingWorkspace={actions.isBusy("open-workspace")}
        stoppingOrchestrator={actions.isScopedBusy("orchestrator-stop")}
        sidebarOpen={ctrl.effectiveSidebarOpen}
        rightPanelOpen={layout.prefs.rightPanelOpen}
        theme={theme}
        onToggleSidebar={ctrl.toggleSidebar}
        onToggleRightPanel={ctrl.toggleRightPanel}
        onSelectPreset={prefs.selectPreset}
        onCustomCmdChange={prefs.setCustomCmd}
        onPaneCountChange={(next) => {
          navigation.cancel();
          prefs.setPaneCount(Math.max(next, props.minPaneCount));
        }}
        onAutoFixChange={prefs.setAutoFix}
        onFocusWorkspace={(wsId) => navigation.navigate(wsId)}
        onFocusApproval={(wsId) => navigation.navigate(wsId, "approval")}
        onOpenWorkspace={(root) => void openWorkspace(root)}
        onOpenPicker={() => prefs.setPickerOpen(true)}
        onStartAll={() =>
          void actions.startOrchestrator(
            SLOT_IDS.slice(0, prefs.paneCount),
            prefs.selectedPreset,
            prefs.customCmd,
            ctrl.effectiveAutoFix,
          )
        }
        onStopAll={() => void actions.stopOrchestrator()}
      />

      <main className="flex min-h-0 flex-1 overflow-hidden">
        <WorkspaceSidebar
          layout={layout}
          forceCollapsed={ctrl.wideInspector}
          workspaceOrder={state.workspaceOrder}
          workspacesById={state.workspacesById}
          activeWorkspaceId={state.activeWorkspaceId}
          recentWorkspaces={state.recentWorkspaces}
          defaultPreset={prefs.selectedPreset}
          slots={visibleSlots}
          tasks={state.tasks}
          aliases={aliases}
          aliasesByRepo={props.aliasesByRepo}
          focusedAgentId={prefs.focusedAgentId}
          renamingAgentId={
            prefs.renameTarget?.surface === "sidebar" ? prefs.renameTarget.agentId : null
          }
          busyKeys={actions.busyKeys}
          presetReady={ctrl.presetReady}
          openingWorkspace={actions.isBusy("open-workspace")}
          onFocusWorkspace={(wsId) => navigation.navigate(wsId)}
          onCloseWorkspace={close.request}
          onOpenWorkspace={(root) => void openWorkspace(root)}
          onOpenPicker={() => prefs.setPickerOpen(true)}
          onFocusAgent={ctrl.focusWorkspaceAgent}
          onStartRename={ctrl.startWorkspaceRename}
          onCommitRename={ctrl.commitRename}
          onCancelRename={prefs.cancelRename}
          onResetAlias={props.onClearAlias}
          onBrowseFiles={(wsId, slot) => ctrl.openAgentTab("files", slot, wsId)}
          onInspectDiff={(wsId, slot) => ctrl.openAgentTab("diff", slot, wsId)}
          onStartAgent={ctrl.startWorkspaceAgent}
          onKillAgent={(wsId, id) => void actions.killAgent(id, wsId)}
          onNewTask={() => prefs.setTaskFormMode({ kind: "create" })}
          onDeleteTask={(id) => void actions.deleteTask(id)}
          onRetryTask={(task) => prefs.setTaskFormMode({ kind: "retry", task })}
          onInspectTask={ctrl.openTaskTab}
          onMenuOpenChange={ctrl.setContextMenuOpen}
        />

        <TerminalWorkspace
          activeWorkspaceId={state.activeWorkspaceId}
          workspaceOrder={state.workspaceOrder}
          workspacesById={state.workspacesById}
          slots={visibleSlots}
          aliases={aliases}
          aliasesByRepo={props.aliasesByRepo}
          layout={layout}
          focusedAgentId={prefs.focusedAgentId}
          expandedAgentId={prefs.expandedAgentId}
          renamingAgentId={
            prefs.renameTarget?.surface === "terminal" ? prefs.renameTarget.agentId : null
          }
          busyKeys={actions.busyKeys}
          canStartManual={ctrl.canStartManual}
          xtermTheme={theme.xtermTheme}
          onFocusAgent={(id) => {
            navigation.cancel();
            prefs.setFocusedAgentId(id);
          }}
          onToggleExpandPane={(id) => {
            navigation.cancel();
            prefs.toggleExpandPane(id);
          }}
          onStartRename={(id) => prefs.startRename(id, "terminal")}
          onCommitRename={ctrl.commitRename}
          onCancelRename={prefs.cancelRename}
          onRegisterWriter={prefs.registerWriter}
          onStartManual={ctrl.startManual}
          onKill={(id) => void actions.killAgent(id)}
          onInspect={(slot) => ctrl.openAgentTab("diff", slot)}
        />

        <RightInspectorPanel
          open={layout.prefs.rightPanelOpen}
          width={ctrl.effectiveRightPanelWidth}
          activeTab={layout.prefs.activeInspectorTab}
          workspaceId={state.activeWorkspaceId}
          target={props.diffTarget}
          targetBranch={state.workspace?.branch ?? null}
          aliases={aliases}
          wideView={ctrl.wideInspector}
          filesTabContent={
            <WorkspaceFilesTab
              files={ctrl.workspaceFiles}
              editor={ctrl.codeEditor}
              slots={visibleSlots}
              tasks={state.tasks}
              aliases={aliases}
              compact={ctrl.effectiveRightPanelWidth < 520}
              onInsertToTerminal={prefs.insertPathToTerminal}
              onInsertSnippetToTerminal={prefs.insertSnippetToTerminal}
            />
          }
          previewTabContent={
            <PreviewBrowserTab
              preview={ctrl.previewSession}
              hasWorkspace={state.activeWorkspaceId !== null}
              focusedTerminalRunning={ctrl.focusedTerminalRunning}
              onInsertSnippetToTerminal={prefs.insertSnippetToTerminal}
              onCreateDesignTask={ctrl.openDesignTask}
            />
          }
          onChangeWidth={ctrl.changeRightPanelWidth}
          onChangeTab={(tab) => layout.patchPrefs((prev) => ({ ...prev, activeInspectorTab: tab }))}
          onToggleWideView={ctrl.toggleWideInspector}
          onInsertSnippetToTerminal={prefs.insertSnippetToTerminal}
          onClose={ctrl.closeRightPanel}
          onMutated={state.refreshAll}
        />
      </main>

      <WorkbenchModals
        onShowApproval={canReveal ? navigation.showApproval : undefined}
        approvalSlotVisible={visibleSlots.some((s) => s.agent_id === approvalAgent)}
        state={state}
        actions={{ ...actions, openWorkspace }}
        prefs={prefs}
        aliases={aliases}
      />
      {close.dialog}
    </div>
  );
}
