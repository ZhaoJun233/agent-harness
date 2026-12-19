import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { LockbayStateResult } from "../hooks/useLockbayState";
import { useProcessInspector } from "../hooks/useProcessInspector";
import { useSplitResize } from "../hooks/useSplitResize";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import type { DiffDrawerTarget } from "../hooks/useWorktreeDiff";
import type { AgentOsProcess } from "../types/agentOs";
import type { AgentSlotState } from "../types/protocol";
import { ManualReviewSheet } from "./ManualReviewSheet";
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
  readonly inspectedProcessId?: string | null;
  readonly onSelectInspectedProcess?: (procId: string) => void;
}

function resolveEffectiveProcessId(
  explicitId: string | null | undefined,
  rootId: string | null | undefined,
  processes: readonly AgentOsProcess[],
): string | null {
  const validExplicit =
    explicitId && (explicitId === rootId || processes.some((p) => p.process_id === explicitId))
      ? explicitId
      : null;
  return validExplicit ?? rootId ?? processes[0]?.process_id ?? null;
}

function computeProcessSheetTarget(
  explicitId: string | null | undefined,
  rootId: string | null | undefined,
  processes: readonly AgentOsProcess[],
  diffTarget: DiffDrawerTarget | null,
): { readonly effectiveProcId: string | null; readonly showProcessSheet: boolean } {
  const effectiveProcId = resolveEffectiveProcessId(explicitId, rootId, processes);
  const showProcessSheet = Boolean(effectiveProcId && (!diffTarget?.taskId || explicitId));
  return { effectiveProcId, showProcessSheet };
}

function isProcessLogActive(layout: LayoutPreferencesHandle, showSheet: boolean): boolean {
  return layout.prefs.rightPanelOpen && layout.prefs.activeInspectorTab === "log" && showSheet;
}

export function WorkbenchInspectorColumn(props: WorkbenchInspectorColumnProps) {
  const { state, prefs, layout, ctrl, aliases, visibleSlots } = props;
  const { pane, inspectorPrefs, goalSession, processTree } = ctrl;

  const rightResize = useSplitResize({
    axis: "col",
    invert: true,
    value: pane.effectiveRightPanelWidth,
    min: pane.rightPanelMinPx,
    max: pane.rightPanelMaxPx,
    onCommit: pane.commitRightPanelWidth,
    onReset: pane.resetRightPanelRatio,
  });

  const processes = processTree?.processes ?? [];
  const { effectiveProcId, showProcessSheet } = computeProcessSheetTarget(
    props.inspectedProcessId,
    goalSession?.activeGoal?.root_process_id,
    processes,
    props.diffTarget,
  );
  const procInspector = useProcessInspector({
    workspaceId: state.activeWorkspaceId,
    processId: effectiveProcId,
    apiBaseUrl: state.apiBaseUrl,
    enabled: isProcessLogActive(layout, showProcessSheet),
  });
  const processLogContent =
    showProcessSheet && effectiveProcId ? (
      <ManualReviewSheet
        processes={processes}
        selectedProcessId={effectiveProcId}
        activeGoal={goalSession?.activeGoal ?? null}
        verdicts={processTree?.verdicts ?? []}
        log={procInspector.log}
        review={procInspector.review}
        usage={procInspector.usage}
        loading={procInspector.loading}
        error={procInspector.error}
        onSelectProcess={(id) => props.onSelectInspectedProcess?.(id)}
        onReload={() => void procInspector.reload()}
      />
    ) : undefined;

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
        hasProcess={showProcessSheet}
        processLogContent={processLogContent}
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
            onSendToGoalDraft={ctrl.sendDesignToGoalDraft}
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
