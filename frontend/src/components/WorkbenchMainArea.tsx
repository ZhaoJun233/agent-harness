import { SIDEBAR_MIN_WIDTH, SIDEBAR_SNAP_COLLAPSE_PX } from "../hooks/layoutPrefsSchema";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { useLockbayActions } from "../hooks/useLockbayActions";
import type { LockbayStateResult } from "../hooks/useLockbayState";
import { useSplitResize } from "../hooks/useSplitResize";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import type { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import type { StageMode } from "../types/agentOs";
import type { AgentSlotState } from "../types/protocol";
import { AppRail } from "./AppRail";
import { SplitSash } from "./SplitSash";
import { WorkbenchInspectorColumn } from "./WorkbenchInspectorColumn";
import { WorkbenchStage } from "./WorkbenchStage";
import { WorkspaceSidebar } from "./WorkspaceSidebar";

export interface WorkbenchMainAreaProps {
  readonly state: LockbayStateResult;
  readonly actions: ReturnType<typeof useLockbayActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
  readonly ctrl: ReturnType<typeof useWorkbenchControllers>;
  readonly navigation: ReturnType<typeof useWorkspaceNavigation>;
  readonly aliases: Readonly<Record<string, string>>;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly visibleSlots: readonly AgentSlotState[];
  readonly openSlotIds?: readonly string[];
  readonly diffTarget: DiffDrawerTarget | null;
  readonly stageMode?: StageMode;
  readonly inspectedProcessId?: string | null;
  readonly onInspectProcess?: (procId: string) => void;
  readonly onClearAlias: (agentId: string, targetRepoRoot?: string | null) => void;
  readonly onOpenWorkspace: (root: string) => Promise<unknown>;
  readonly onRequestCloseWorkspace: (workspaceId: string) => void;
}

export function WorkbenchMainArea(props: WorkbenchMainAreaProps) {
  const { state, actions, prefs, theme, layout, ctrl, navigation, aliases, visibleSlots } = props;
  const { pane, goalSession, processTree } = ctrl;

  const sidebarResize = useSplitResize({
    axis: "col",
    value: pane.effectiveSidebarWidth,
    min: SIDEBAR_MIN_WIDTH,
    max: pane.maxSidebarWidth,
    snapCollapseThreshold: SIDEBAR_SNAP_COLLAPSE_PX,
    onCommit: pane.commitSidebarWidth,
    onSnapCollapse: pane.collapseSidebar,
    onReset: pane.resetSidebarWidth,
  });

  const activeSidebarWidth = sidebarResize.liveValue ?? pane.effectiveSidebarWidth;
  const sidebarRenId =
    prefs.renameTarget?.surface === "sidebar" ? prefs.renameTarget.agentId : null;
  const stageMode = props.stageMode;
  const rootProc = processTree?.processes.find((p) => p.kind === "root");
  const goalPresetsByGoalId =
    goalSession?.activeGoalId && rootProc
      ? { [goalSession.activeGoalId]: rootProc.preset_id }
      : undefined;

  return (
    <main className="relative flex min-h-0 flex-1 overflow-hidden">
      {stageMode !== undefined && (
        <AppRail
          open={ctrl.railOpen ?? true}
          page={ctrl.route?.page}
          onNavigate={ctrl.route?.go}
          onToggleSettings={ctrl.route?.toggleSettings}
          stageMode={stageMode}
          sidebarOpen={pane.effectiveSidebarOpen}
          rightPanelOpen={layout.prefs.rightPanelOpen}
          resolvedTheme={theme.resolvedTheme}
          onSelectStageMode={(mode) => ctrl.selectStageMode?.(mode)}
          onToggleSidebar={pane.toggleSidebar}
          onToggleRightPanel={pane.toggleRightPanel}
          onCycleTheme={theme.cycleTheme}
          onToggleRail={() => ctrl.toggleRail?.()}
        />
      )}

      <WorkspaceSidebar
        layout={layout}
        width={activeSidebarWidth}
        hasExternalSash={pane.effectiveSidebarOpen}
        forceCollapsed={pane.wideInspector || pane.sidebarAutoCollapsed}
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
        renamingAgentId={sidebarRenId}
        busyKeys={actions.busyKeys}
        presetReady={ctrl.presetReady}
        openingWorkspace={actions.isBusy("open-workspace")}
        goalNav={
          goalSession
            ? {
                goals: goalSession.goals,
                activeGoalId: goalSession.activeGoalId,
                goalPresetsByGoalId,
                onSelectGoal: (goalId) => {
                  goalSession.selectGoal(goalId);
                  if (stageMode === "cli") ctrl.selectStageMode?.("chat");
                },
                onNewGoal: () => {
                  goalSession.startNewChat();
                  if (stageMode === "cli") ctrl.selectStageMode?.("chat");
                },
              }
            : undefined
        }
        onCollapseSidebar={stageMode !== undefined ? pane.collapseSidebar : undefined}
        onFocusWorkspace={(wsId) => navigation.navigate(wsId)}
        onCloseWorkspace={props.onRequestCloseWorkspace}
        onOpenWorkspace={(root) => void props.onOpenWorkspace(root)}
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

      {pane.effectiveSidebarOpen && (
        <SplitSash
          axis="col"
          label="调整左侧栏宽度"
          valueNow={activeSidebarWidth}
          valueMin={SIDEBAR_MIN_WIDTH}
          valueMax={pane.maxSidebarWidth}
          valueText={`${activeSidebarWidth} px`}
          dragging={sidebarResize.dragging}
          snappedCollapsed={sidebarResize.snappedCollapsed}
          badgeText={sidebarResize.snappedCollapsed ? "松手折叠" : `${activeSidebarWidth} px`}
          onPointerDown={sidebarResize.handlePointerDown}
          onDoubleClick={sidebarResize.handleDoubleClick}
          onKeyDown={sidebarResize.handleKeyDown}
        />
      )}

      <WorkbenchStage
        stageMode={stageMode}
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
        openSlotIds={props.openSlotIds}
        onInspectProcess={props.onInspectProcess}
      />

      <WorkbenchInspectorColumn
        state={state}
        prefs={prefs}
        layout={layout}
        ctrl={ctrl}
        aliases={aliases}
        visibleSlots={visibleSlots}
        diffTarget={props.diffTarget}
        inspectedProcessId={props.inspectedProcessId}
        onSelectInspectedProcess={props.onInspectProcess}
      />
    </main>
  );
}
