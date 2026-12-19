import { resolveStartAllSlotIds } from "../hooks/terminalSplitLayout";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import type { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import { Toolbar } from "./Toolbar";
import type { WorkbenchShellProps } from "./WorkbenchShell";

export function WorkbenchToolbar(
  props: WorkbenchShellProps & {
    readonly ctrl: ReturnType<typeof useWorkbenchControllers>;
    readonly navigation: ReturnType<typeof useWorkspaceNavigation>;
    readonly openSlotIds: readonly string[];
    readonly openWorkspace: (root: string) => Promise<unknown>;
  },
) {
  const { state, actions, prefs, theme, layout, ctrl, navigation, openSlotIds } = props;
  return (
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
      legacySlotsExpanded={
        layout.prefs.expandedLegacySlots || state.orchestratorRunning || ctrl.activeSlotCount > 0
      }
      theme={theme}
      onSelectStageMode={ctrl.selectStageMode}
      onToggleLegacyControls={() =>
        layout.patchPrefs((prev) => ({
          ...prev,
          expandedLegacySlots: !prev.expandedLegacySlots,
        }))
      }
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
      onOpenWorkspace={(root) => void props.openWorkspace(root)}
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
  );
}
