import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { LockbayStateResult } from "../hooks/useLockbayState";
import { useSplitResize } from "../hooks/useSplitResize";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import type { AgentSlotState } from "../types/protocol";
import { PreviewBrowserTab } from "./PreviewBrowserTab";
import { RightInspectorPanel } from "./RightInspectorPanel";
import { SplitSash } from "./SplitSash";
import { WorkspaceFilesTab } from "./WorkspaceFilesTab";

export interface WorkbenchInspectorColumnProps {
  readonly state: LockbayStateResult;
  readonly prefs: WorkbenchSessionPrefs;
  readonly layout: LayoutPreferencesHandle;
  readonly ctrl: ReturnType<typeof useWorkbenchControllers>;
  readonly aliases: Readonly<Record<string, string>>;
  readonly visibleSlots: readonly AgentSlotState[];
  readonly diffTarget: DiffDrawerTarget | null;
}

export function WorkbenchInspectorColumn(props: WorkbenchInspectorColumnProps) {
  const { state, prefs, layout, ctrl, aliases, visibleSlots } = props;
  const { pane, inspectorPrefs } = ctrl;

  const rightResize = useSplitResize({
    axis: "col",
    invert: true,
    value: pane.effectiveRightPanelWidth,
    min: pane.rightPanelMinPx,
    max: pane.rightPanelMaxPx,
    onCommit: pane.commitRightPanelWidth,
    onReset: pane.resetRightPanelRatio,
  });

  const activeRightWidth = pane.rightPanelFullWidth
    ? pane.effectiveRightPanelWidth
    : (rightResize.liveValue ?? pane.effectiveRightPanelWidth);
  const rightPct = Math.round((activeRightWidth / Math.max(1, pane.mainWidth)) * 100);
  const compact = !pane.rightPanelFullWidth && activeRightWidth < 520;
  const onChangeTab =
    inspectorPrefs?.selectTab ??
    ((tab) => layout.patchPrefs((prev) => ({ ...prev, activeInspectorTab: tab })));

  return (
    <>
      {layout.prefs.terminalOpen && layout.prefs.rightPanelOpen && (
        <SplitSash
          axis="col"
          label="调整右侧检视面板宽度"
          valueNow={activeRightWidth}
          valueMin={pane.rightPanelMinPx}
          valueMax={pane.rightPanelMaxPx}
          valueText={`${activeRightWidth} px`}
          dragging={rightResize.dragging}
          badgeText={`${activeRightWidth} px (${rightPct}%)`}
          onPointerDown={rightResize.handlePointerDown}
          onDoubleClick={rightResize.handleDoubleClick}
          onKeyDown={rightResize.handleKeyDown}
        />
      )}

      <RightInspectorPanel
        open={layout.prefs.rightPanelOpen}
        width={activeRightWidth}
        fullWidth={pane.rightPanelFullWidth}
        hasExternalSash={layout.prefs.terminalOpen}
        openTabs={layout.prefs.openInspectorTabs}
        activeTab={layout.prefs.activeInspectorTab}
        workspaceId={state.activeWorkspaceId}
        target={props.diffTarget}
        targetBranch={state.workspace?.branch ?? null}
        aliases={aliases}
        wideView={ctrl.wideInspector}
        diffSidebarOpen={layout.prefs.diffSidebarOpen}
        diffSidebarWidth={layout.prefs.diffSidebarWidth}
        filesTabContent={
          <WorkspaceFilesTab
            files={ctrl.workspaceFiles}
            editor={ctrl.codeEditor}
            slots={visibleSlots}
            tasks={state.tasks}
            aliases={aliases}
            compact={compact}
            fileTreeOpen={layout.prefs.fileTreeOpen}
            fileTreeWidth={layout.prefs.fileTreeWidth}
            closeActiveEditorTabSeq={ctrl.closeActiveEditorTabSeq}
            onToggleFileTree={inspectorPrefs?.toggleFileTree}
            onCommitFileTreeWidth={inspectorPrefs?.commitFileTreeWidth}
            onCollapseFileTree={inspectorPrefs?.collapseFileTree}
            onResetFileTreeWidth={inspectorPrefs?.resetFileTreeWidth}
            onInsertToTerminal={prefs.insertPathToTerminal}
            onInsertSnippetToTerminal={prefs.insertSnippetToTerminal}
          />
        }
        previewTabContent={
          <PreviewBrowserTab
            preview={ctrl.previewSession}
            hasWorkspace={state.activeWorkspaceId !== null}
            focusedTerminalRunning={ctrl.focusedTerminalRunning}
            previewFreeSize={layout.prefs.previewFreeSize ?? undefined}
            designCardCollapsed={layout.prefs.designCardCollapsed}
            designCardHeight={layout.prefs.designCardHeight}
            onCommitPreviewFreeSize={inspectorPrefs?.commitPreviewFreeSize}
            onResetPreviewFreeSize={inspectorPrefs?.resetPreviewFreeSize}
            onToggleDesignCardCollapsed={inspectorPrefs?.toggleDesignCardCollapsed}
            onCommitDesignCardHeight={inspectorPrefs?.commitDesignCardHeight}
            onResetDesignCardHeight={inspectorPrefs?.resetDesignCardHeight}
            onInsertSnippetToTerminal={prefs.insertSnippetToTerminal}
            onCreateDesignTask={ctrl.openDesignTask}
          />
        }
        onChangeWidth={ctrl.changeRightPanelWidth}
        onChangeTab={onChangeTab}
        onCloseTab={inspectorPrefs?.closeTab}
        onOpenTab={inspectorPrefs?.openTab}
        onToggleDiffSidebar={inspectorPrefs?.toggleDiffSidebar}
        onCommitDiffSidebarWidth={inspectorPrefs?.commitDiffSidebarWidth}
        onCollapseDiffSidebar={inspectorPrefs?.collapseDiffSidebar}
        onResetDiffSidebarWidth={inspectorPrefs?.resetDiffSidebarWidth}
        onToggleWideView={ctrl.toggleWideInspector}
        onInsertSnippetToTerminal={prefs.insertSnippetToTerminal}
        onClose={ctrl.closeRightPanel}
        onMutated={state.refreshAll}
      />
    </>
  );
}
