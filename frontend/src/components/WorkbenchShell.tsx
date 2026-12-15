import { useEffect, useState } from "react";
import { resolveStartAllSlotIds } from "../hooks/terminalSplitLayout";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { useLockbayActions } from "../hooks/useLockbayActions";
import type { LockbayStateResult } from "../hooks/useLockbayState";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import { SLOT_IDS } from "../hooks/useWorkbenchLayout";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import type { AgentSlotState } from "../types/protocol";
import { CommandPalette } from "./CommandPalette";
import { Toolbar } from "./Toolbar";
import { WorkbenchMainArea } from "./WorkbenchMainArea";
import { WorkbenchModals } from "./WorkbenchModals";
import { useWorkspaceClosePrompt } from "./WorkspaceClosePrompt";

export interface WorkbenchShellProps {
  readonly state: LockbayStateResult;
  readonly actions: ReturnType<typeof useLockbayActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
  readonly aliases: Readonly<Record<string, string>>;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly onSetAlias: (agentId: string, name: string, targetRepoRoot?: string | null) => void;
  readonly onClearAlias: (agentId: string, targetRepoRoot?: string | null) => void;
  readonly visibleSlots: readonly AgentSlotState[];
  readonly openSlotIds?: readonly string[];
  readonly minPaneCount: number;
  readonly effectivePaneCount: number;
  readonly diffTarget: DiffDrawerTarget | null;
}

export function WorkbenchShell(props: WorkbenchShellProps) {
  const { state, actions, prefs, theme, layout, aliases, visibleSlots } = props;
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [inspectedProcessId, setInspectedProcessId] = useState<string | null>(null);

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
  const openSlotIds = props.openSlotIds ?? visibleSlots.map((slot) => slot.agent_id);
  const ctrl = useWorkbenchControllers({
    navigation,
    state,
    actions,
    prefs,
    theme,
    layout,
    visibleSlots,
    openSlotIds,
    onSetAlias: props.onSetAlias,
  });

  useEffect(() => {
    if (ctrl.commandPaletteSeq > 0) setPaletteOpen((v) => !v);
  }, [ctrl.commandPaletteSeq]);

  const activeWsId = state.activeWorkspaceId;
  const activeGoalId = ctrl.goalSession.activeGoalId;
  const legacyTaskRef = prefs.inspectorRef?.kind === "task" ? prefs.inspectorRef.taskId : null;
  useEffect(() => {
    void activeWsId;
    void activeGoalId;
    setInspectedProcessId(null);
  }, [activeGoalId, activeWsId]);
  useEffect(() => {
    if (legacyTaskRef) setInspectedProcessId(null);
  }, [legacyTaskRef]);

  const close = useWorkspaceClosePrompt(
    ctrl.codeEditor,
    actions.closeWorkspace,
    (id) => state.workspacesById[id]?.summary.repo_root,
  );
  const openWorkspace = (root: string) => {
    navigation.clearArrival();
    return actions.openWorkspace(root);
  };
  const inspectProcess = (procId: string): void => {
    prefs.setInspectorRef(null);
    setInspectedProcessId(procId);
  };
  const openManualReview = (): void => {
    const procId =
      inspectedProcessId ??
      ctrl.goalSession.activeGoal?.root_process_id ??
      ctrl.processTree.processes[0]?.process_id ??
      null;
    prefs.setInspectorRef(null);
    if (procId) setInspectedProcessId(procId);
    ctrl.pane.openInspectorSurface("log");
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
        terminalOpen={layout.prefs.terminalOpen}
        rightPanelOpen={layout.prefs.rightPanelOpen}
        stageMode={ctrl.stageMode}
        theme={theme}
        onSelectStageMode={ctrl.selectStageMode}
        onResetLayout={ctrl.pane.resetLayout}
        onToggleSidebar={ctrl.toggleSidebar}
        onToggleTerminal={ctrl.toggleTerminal}
        onToggleRightPanel={ctrl.toggleRightPanel}
        onSelectPreset={prefs.selectPreset}
        onCustomCmdChange={prefs.setCustomCmd}
        onPaneCountChange={(next) => {
          navigation.cancel();
          const bounded = Math.max(next, props.minPaneCount);
          prefs.setPaneCount(bounded);
          ctrl.pane.setRepoPaneCount(state.workspace?.repo_root ?? null, bounded);
        }}
        onAutoFixChange={prefs.setAutoFix}
        onFocusWorkspace={(wsId) => navigation.navigate(wsId)}
        onFocusApproval={(wsId) => {
          ctrl.pane.openTerminalCanvas();
          navigation.navigate(wsId, "approval");
        }}
        onOpenWorkspace={(root) => void openWorkspace(root)}
        onOpenPicker={() => prefs.setPickerOpen(true)}
        onStartAll={() =>
          void actions.startOrchestrator(
            resolveStartAllSlotIds(openSlotIds),
            prefs.selectedPreset,
            prefs.customCmd,
            ctrl.effectiveAutoFix,
          )
        }
        onStopAll={() => void actions.stopOrchestrator()}
      />

      <WorkbenchMainArea
        state={state}
        actions={actions}
        prefs={prefs}
        theme={theme}
        layout={layout}
        ctrl={ctrl}
        navigation={navigation}
        aliases={aliases}
        aliasesByRepo={props.aliasesByRepo}
        visibleSlots={visibleSlots}
        openSlotIds={openSlotIds}
        diffTarget={props.diffTarget}
        stageMode={ctrl.stageMode}
        inspectedProcessId={inspectedProcessId}
        onInspectProcess={inspectProcess}
        onClearAlias={props.onClearAlias}
        onOpenWorkspace={openWorkspace}
        onRequestCloseWorkspace={close.request}
      />

      <CommandPalette
        open={paletteOpen}
        workspaces={ctrl.workspaceSummaries}
        goals={ctrl.goalSession.goals}
        skills={ctrl.goalSession.skills}
        onClose={() => setPaletteOpen(false)}
        onFocusWorkspace={(wsId) => navigation.navigate(wsId)}
        onSelectGoal={(goalId) => {
          ctrl.goalSession.selectGoal(goalId);
          if (ctrl.stageMode === "cli") ctrl.selectStageMode("chat");
        }}
        onNewGoal={() => {
          ctrl.goalSession.startNewChat();
          if (ctrl.stageMode === "cli") ctrl.selectStageMode("chat");
        }}
        onSelectStageMode={ctrl.selectStageMode}
        onFocusApproval={ctrl.focusApproval}
        onToggleSidebar={ctrl.toggleSidebar}
        onToggleInspector={ctrl.toggleRightPanel}
        onCycleTheme={theme.cycleTheme}
        onOpenManualReview={openManualReview}
      />

      <WorkbenchModals
        onShowApproval={
          canReveal
            ? () => {
                ctrl.pane.openTerminalCanvas();
                navigation.showApproval();
              }
            : undefined
        }
        approvalSlotVisible={visibleSlots.some((s) => s.agent_id === approvalAgent)}
        suppressApprovalModal={ctrl.stageMode !== "cli"}
        state={state}
        actions={{ ...actions, openWorkspace }}
        prefs={prefs}
        aliases={aliases}
      />
      {close.dialog}
    </div>
  );
}
