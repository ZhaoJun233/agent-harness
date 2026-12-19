import { useState } from "react";
import { useAttachedProcessCli } from "../hooks/useAttachedProcessCli";
import { createGoalDraftStore, type GoalDraftStore } from "../hooks/useGoalDraft";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { useLockbayActions } from "../hooks/useLockbayActions";
import type { LockbayStateResult } from "../hooks/useLockbayState";
import { useProcessInspector } from "../hooks/useProcessInspector";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import type { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import type { StageMode } from "../types/agentOs";
import type { AgentSlotState } from "../types/protocol";
import { repoDisplayName } from "../types/workspaces";
import { ChatComposer } from "./ChatComposer";
import { ChatStageDock } from "./ChatStageDock";
import { ChatTimeline } from "./ChatTimeline";
import { EmptyWorkbenchCanvas } from "./EmptyWorkbenchCanvas";
import { TerminalWorkspace } from "./TerminalWorkspace";

export interface WorkbenchStageProps {
  readonly stageMode?: StageMode;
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
  readonly onInspectProcess?: (procId: string) => void;
}

function resolveStageVisibility(stageMode: StageMode | undefined, terminalOpen: boolean) {
  const showChat = stageMode === "chat" || stageMode === "split";
  if (stageMode === undefined) return { showChat, showTerminal: terminalOpen };
  if (stageMode === "split") return { showChat, showTerminal: true };
  return { showChat, showTerminal: stageMode === "cli" && terminalOpen };
}

function ChatStagePane(props: {
  readonly stageMode: StageMode;
  readonly draftStore: GoalDraftStore;
  readonly state: LockbayStateResult;
  readonly actions: ReturnType<typeof useLockbayActions>;
  readonly theme: ThemePreferenceState;
  readonly ctrl: ReturnType<typeof useWorkbenchControllers>;
  readonly onOpenCli: (procId?: string) => void;
  readonly onInspectProcess?: (procId: string) => void;
}) {
  const { stageMode, state, theme, ctrl, onOpenCli } = props;
  const { pane, goalSession, processTree } = ctrl;
  const workspaceName = state.workspace ? repoDisplayName(state.workspace.repo_root) : null;
  const rootProcId = goalSession?.activeGoal?.root_process_id ?? null;
  const rootInspector = useProcessInspector({
    workspaceId: state.activeWorkspaceId,
    processId: rootProcId,
    apiBaseUrl: state.apiBaseUrl,
    enabled: Boolean(rootProcId),
    usageOnly: true,
  });
  if (!goalSession) return null;

  const cls =
    stageMode === "split"
      ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-r border-[var(--border-hairline)]"
      : "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden";

  return (
    <div className={cls}>
      <ChatTimeline
        workspaceName={workspaceName}
        branch={state.workspace?.branch ?? null}
        resolvedTheme={theme.resolvedTheme}
        presets={goalSession.agentOsPresets}
        skills={goalSession.skills}
        activeGoal={goalSession.activeGoal}
        processes={processTree?.processes ?? []}
        rootUsage={rootInspector.usage}
        transcript={goalSession.transcript}
        verdicts={processTree?.verdicts ?? []}
        hasMoreHistory={goalSession.hasMoreHistory}
        hasNewerGap={goalSession.hasNewerGap}
        missedLiveCount={goalSession.missedLiveCount}
        loadingHistory={goalSession.loadingHistory}
        historyError={goalSession.historyError}
        prependCount={goalSession.prependCount}
        jumpToLatestCount={goalSession.jumpToLatestCount}
        submitting={goalSession.submitting}
        error={goalSession.goalError}
        onLoadOlderHistory={goalSession.loadOlderHistory}
        onJumpToLatest={goalSession.jumpToLatest}
        onRetryHistory={goalSession.retryInitialLoad}
        onResumeGoal={goalSession.resumeGoal}
        onCreateGoal={goalSession.createGoal}
        onSendMessage={goalSession.sendGoalMessage}
        onUpdatePermission={goalSession.updatePermission}
        onOpenCli={onOpenCli}
        onCancelGoal={goalSession.cancelGoal}
        onOpenInspector={() => pane.openInspectorSurface("diff")}
        onDismissError={goalSession.dismissGoalError}
        dockSlot={<ChatStageDock {...props} />}
        composerSlot={
          <ChatComposer
            key={JSON.stringify([state.activeWorkspaceId, goalSession.activeGoalId])}
            workspaceId={state.activeWorkspaceId}
            draftStore={props.draftStore}
            defaults={ctrl.settings?.base}
            workspaceName={workspaceName}
            branch={state.workspace?.branch ?? null}
            presets={goalSession.agentOsPresets}
            skills={goalSession.skills}
            activeGoal={goalSession.activeGoal}
            processes={processTree?.processes ?? []}
            rootUsage={rootInspector.usage}
            submitting={goalSession.submitting}
            onCreateGoal={goalSession.createGoal}
            onSendMessage={goalSession.sendGoalMessage}
            onUpdatePermission={goalSession.updatePermission}
            onOpenCli={onOpenCli}
          />
        }
      />
    </div>
  );
}

export function WorkbenchStage(props: WorkbenchStageProps) {
  const { stageMode, state, actions, prefs, theme, layout, ctrl, navigation, aliases } = props;
  const { pane } = ctrl;
  const [fallbackDraftStore] = useState(createGoalDraftStore);
  const draftStore = ctrl.goalDraftStore ?? fallbackDraftStore;
  const terminalRenId =
    prefs.renameTarget?.surface === "terminal" ? prefs.renameTarget.agentId : null;
  const { showChat, showTerminal } = resolveStageVisibility(stageMode, layout.prefs.terminalOpen);
  const procCli = useAttachedProcessCli({
    workspaceId: state.activeWorkspaceId,
    stageMode,
    activeGoal: ctrl.goalSession?.activeGoal ?? null,
    processes: ctrl.processTree?.processes ?? [],
    visibleSlots: props.visibleSlots,
    aliases,
    focusedAgentId: prefs.focusedAgentId,
    manualFocusSeq: prefs.manualFocusSeq,
    setFocusedAgentId: prefs.setFocusedAgentId,
    selectStageMode: ctrl.selectStageMode,
    cancelProcess: ctrl.processTree?.cancelProcess,
    onHideSlot: ctrl.hideTerminalSlot,
    onKillSlot: (id) => void actions.killAgent(id),
    onKillAndCloseSlot: ctrl.killAndCloseTerminalSlot,
  });

  return (
    <>
      {showChat && stageMode && (
        <ChatStagePane
          draftStore={draftStore}
          stageMode={stageMode}
          state={state}
          actions={actions}
          theme={theme}
          ctrl={ctrl}
          onOpenCli={procCli.openCliFor}
          onInspectProcess={props.onInspectProcess}
        />
      )}

      <div
        data-terminal-region="true"
        ref={(el) => {
          if (el) el.inert = !showTerminal;
        }}
        className={showTerminal ? "flex min-w-0 flex-1 flex-col overflow-hidden" : "hidden"}
      >
        <TerminalWorkspace
          activeWorkspaceId={state.activeWorkspaceId}
          activeRepoRoot={state.workspace?.repo_root ?? null}
          openSlotIds={props.openSlotIds}
          workspaceOrder={state.workspaceOrder}
          workspacesById={state.workspacesById}
          slots={procCli.terminalSlots}
          processes={ctrl.processTree?.processes ?? []}
          aliases={procCli.terminalAliases}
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
            procCli.handleFocusSlot(id);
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
          onKill={procCli.handleKill}
          onInspect={(slot) => ctrl.openAgentTab("diff", slot)}
          onInspectProcess={(procId) => {
            props.onInspectProcess?.(procId);
            pane.openInspectorSurface("log");
          }}
          onMessageProcess={ctrl.processTree?.messageProcess}
          onAddSlot={ctrl.addTerminalSlot}
          onHideSlot={procCli.handleHideSlot}
          onKillAndCloseSlot={procCli.handleKillAndClose}
        />
      </div>

      {!showChat && pane.showEmptyCanvas && (
        <EmptyWorkbenchCanvas
          sidebarOpen={pane.effectiveSidebarOpen}
          onOpenTerminal={pane.openTerminalCanvas}
          onOpenCodeEditor={() => pane.openInspectorSurface("files")}
          onOpenPreview={() => pane.openInspectorSurface("preview")}
          onOpenSidebar={pane.toggleSidebar}
          onResetLayout={pane.resetLayout}
        />
      )}
    </>
  );
}
