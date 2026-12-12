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
        terminalOpen={layout.prefs.terminalOpen}
        rightPanelOpen={layout.prefs.rightPanelOpen}
        theme={theme}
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
        onClearAlias={props.onClearAlias}
        onOpenWorkspace={openWorkspace}
        onRequestCloseWorkspace={close.request}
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
        state={state}
        actions={{ ...actions, openWorkspace }}
        prefs={prefs}
        aliases={aliases}
      />
      {close.dialog}
    </div>
  );
}
