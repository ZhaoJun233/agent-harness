import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { CloseConfirmModal } from "./components/CloseConfirmModal";
import { StartupGuard } from "./components/StartupGuard";
import { WorkbenchShell } from "./components/WorkbenchShell";
import { useAgentAliases } from "./hooks/useAgentAliases";
import { useHarnessActions } from "./hooks/useHarnessActions";
import { isSlotBusy, useHarnessState } from "./hooks/useHarnessState";
import { useLayoutPreferences } from "./hooks/useLayoutPreferences";
import { useThemePreference } from "./hooks/useThemePreference";
import {
  buildVisibleSlots,
  computeMinPaneCount,
  resolveInspectorTarget,
} from "./hooks/useWorkbenchLayout";
import { useWorkbenchSessionPrefs } from "./hooks/useWorkbenchSessionPrefs";
import { createWorkspaceFocusOrder } from "./hooks/workspaceFocusOrder";

export function App() {
  const theme = useThemePreference();
  const layout = useLayoutPreferences();
  const focusOrder = useMemo(createWorkspaceFocusOrder, []);
  const state = useHarnessState(focusOrder);
  const actions = useHarnessActions({
    activeWorkspaceId: state.activeWorkspaceId,
    onError: state.reportError,
    onAfterRefresh: state.refreshAll,
    onHydrateWorkspace: state.hydrateWorkspace,
    onWorkspacesUpdated: state.applyWorkspacesUpdate,
    focusOrder,
  });

  const currentRepo = state.workspace?.repo_root ?? null;
  const aliasState = useAgentAliases(currentRepo);
  const workspacesByIdRef = useRef(state.workspacesById);
  workspacesByIdRef.current = state.workspacesById;
  const isAgentRunning = useCallback((wsId: string, agentId: string): boolean => {
    const slot = workspacesByIdRef.current[wsId]?.agents.find((a) => a.agent_id === agentId);
    return slot !== undefined && isSlotBusy(slot);
  }, []);
  const prefs = useWorkbenchSessionPrefs(state.presets, state.activeWorkspaceId, isAgentRunning);
  const minPaneCount = useMemo(() => computeMinPaneCount(state.agents), [state.agents]);
  const effectivePaneCount = Math.max(prefs.paneCount, minPaneCount);
  const approvalAgent = state.approvals[0]?.agent_id;
  const revealedApproval = prefs.focusedAgentId === approvalAgent ? approvalAgent : undefined;
  const displayPaneCount = Math.max(effectivePaneCount, prefs.previewPaneCount);
  const visibleSlots = useMemo(
    () =>
      buildVisibleSlots(
        state.agents,
        displayPaneCount,
        prefs.selectedPreset,
        revealedApproval,
        prefs.focusedAgentId,
      ),
    [displayPaneCount, prefs.selectedPreset, state.agents, revealedApproval, prefs.focusedAgentId],
  );
  const { focusedAgentId, setFocusedAgentId } = prefs;
  useLayoutEffect(() => {
    const first = visibleSlots[0];
    if (first && !visibleSlots.some((slot) => slot.agent_id === focusedAgentId)) {
      setFocusedAgentId(first.agent_id);
    }
  }, [visibleSlots, focusedAgentId, setFocusedAgentId]);
  const diffTarget = useMemo(
    () => resolveInspectorTarget(prefs.inspectorRef, state.tasks, state.agents),
    [prefs.inspectorRef, state.agents, state.tasks],
  );

  if (state.bootPhase !== "ready") {
    return (
      <>
        <StartupGuard
          phase={state.bootPhase}
          attempt={state.bootAttempt}
          message={state.bootMessage}
          apiBaseUrl={state.apiBaseUrl}
          onRetry={state.retryBootstrap}
          onExit={() => void state.closeGuard.exitApp()}
        />
        <CloseConfirmModal
          open={state.closeGuard.closeConfirmOpen}
          busy={state.closeGuard.forceClosing}
          activeWorkspaces={state.closeGuard.activeWorkspaces}
          dirtyTabCount={state.closeGuard.dirtyTabCount}
          onCancel={state.closeGuard.cancelClose}
          onConfirmForceClose={state.closeGuard.confirmForceClose}
        />
      </>
    );
  }

  return (
    <WorkbenchShell
      state={state}
      actions={actions}
      prefs={prefs}
      theme={theme}
      layout={layout}
      aliases={aliasState.aliases}
      aliasesByRepo={aliasState.aliasesByRepo}
      onSetAlias={aliasState.setAlias}
      onClearAlias={aliasState.clearAlias}
      visibleSlots={visibleSlots}
      minPaneCount={minPaneCount}
      effectivePaneCount={effectivePaneCount}
      diffTarget={diffTarget}
    />
  );
}

export default App;
