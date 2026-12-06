import { SIDEBAR_MIN_WIDTH, SIDEBAR_SNAP_COLLAPSE_PX } from "../hooks/layoutPrefsSchema";
import type { useHarnessActions } from "../hooks/useHarnessActions";
import type { HarnessStateResult } from "../hooks/useHarnessState";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import { useSplitResize } from "../hooks/useSplitResize";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import type { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import type { AgentSlotState } from "../types/protocol";
import { EmptyWorkbenchCanvas } from "./EmptyWorkbenchCanvas";
import { SplitSash } from "./SplitSash";
import { TerminalWorkspace } from "./TerminalWorkspace";
import { WorkbenchInspectorColumn } from "./WorkbenchInspectorColumn";
import { WorkspaceSidebar } from "./WorkspaceSidebar";

export interface WorkbenchMainAreaProps {
  readonly state: HarnessStateResult;
  readonly actions: ReturnType<typeof useHarnessActions>;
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
  readonly onClearAlias: (agentId: string, targetRepoRoot?: string | null) => void;
  readonly onOpenWorkspace: (root: string) => Promise<unknown>;
  readonly onRequestCloseWorkspace: (workspaceId: string) => void;
}

export function WorkbenchMainArea(props: WorkbenchMainAreaProps) {
  const { state, actions, prefs, theme, layout, ctrl, navigation, aliases, visibleSlots } = props;
  const { pane } = ctrl;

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
  const terminalRenId =
    prefs.renameTarget?.surface === "terminal" ? prefs.renameTarget.agentId : null;

  return (
    <main className="flex min-h-0 flex-1 overflow-hidden">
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

      <div
        data-terminal-region="true"
        ref={(el) => {
          if (el) el.inert = !layout.prefs.terminalOpen;
        }}
        className={
          layout.prefs.terminalOpen ? "flex min-w-0 flex-1 flex-col overflow-hidden" : "hidden"
        }
      >
        <TerminalWorkspace
          activeWorkspaceId={state.activeWorkspaceId}
          activeRepoRoot={state.workspace?.repo_root ?? null}
          openSlotIds={props.openSlotIds}
          workspaceOrder={state.workspaceOrder}
          workspacesById={state.workspacesById}
          slots={visibleSlots}
          aliases={aliases}
          aliasesByRepo={props.aliasesByRepo}
          layout={layout}
          focusedAgentId={prefs.focusedAgentId}
          expandedAgentId={prefs.expandedAgentId}
          renamingAgentId={terminalRenId}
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
          onAddSlot={ctrl.addTerminalSlot}
          onHideSlot={ctrl.hideTerminalSlot}
          onKillAndCloseSlot={ctrl.killAndCloseTerminalSlot}
        />
      </div>

      {pane.showEmptyCanvas && (
        <EmptyWorkbenchCanvas
          sidebarOpen={pane.effectiveSidebarOpen}
          onOpenTerminal={pane.openTerminalCanvas}
          onOpenCodeEditor={() => pane.openInspectorSurface("files")}
          onOpenPreview={() => pane.openInspectorSurface("preview")}
          onOpenSidebar={pane.toggleSidebar}
          onResetLayout={pane.resetLayout}
        />
      )}

      <WorkbenchInspectorColumn
        state={state}
        prefs={prefs}
        layout={layout}
        ctrl={ctrl}
        aliases={aliases}
        visibleSlots={visibleSlots}
        diffTarget={props.diffTarget}
      />
    </main>
  );
}
