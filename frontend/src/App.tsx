import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { CloseConfirmModal } from "./components/CloseConfirmModal";
import { StartupGuard } from "./components/StartupGuard";
import { WorkbenchShell } from "./components/WorkbenchShell";
import { isAgentOsProcessId } from "./hooks/agentOsTerminalSlot";
import { upsertRepoLayoutPrefs } from "./hooks/layoutPrefsMigration";
import { computeNextOpenedSlotIds, resolveRepoLayoutPrefs } from "./hooks/terminalSplitLayout";
import { useAgentAliases } from "./hooks/useAgentAliases";
import { useLayoutPreferences } from "./hooks/useLayoutPreferences";
import { useLockbayActions } from "./hooks/useLockbayActions";
import { isSlotBusy, useLockbayState } from "./hooks/useLockbayState";
import { useThemePreference } from "./hooks/useThemePreference";
import {
  buildOpenSlots,
  computeMinPaneCount,
  resolveInspectorTarget,
  SLOT_IDS,
} from "./hooks/useWorkbenchLayout";
import { useWorkbenchSessionPrefs } from "./hooks/useWorkbenchSessionPrefs";
import { createWorkspaceFocusOrder } from "./hooks/workspaceFocusOrder";

export function App() {
  const theme = useThemePreference();
  const layout = useLayoutPreferences();
  const focusOrder = useMemo(createWorkspaceFocusOrder, []);
  const state = useLockbayState(focusOrder);
  const actions = useLockbayActions({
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
  const revealAgentRef = useRef<(agentId: string) => void>(() => {});
  const onRevealAgent = useCallback((agentId: string): void => {
    revealAgentRef.current(agentId);
  }, []);
  const prefs = useWorkbenchSessionPrefs(
    state.presets,
    state.activeWorkspaceId,
    isAgentRunning,
    onRevealAgent,
  );
  const repoPrefs = useMemo(
    () => resolveRepoLayoutPrefs(layout.prefs.byRepo, currentRepo, prefs.paneCount),
    [currentRepo, layout.prefs.byRepo, prefs.paneCount],
  );
  const openSlotIds = repoPrefs.openSlotIds;
  revealAgentRef.current = (agentId: string): void => {
    const wsId = state.activeWorkspaceId;
    const busy = wsId !== null && isAgentRunning(wsId, agentId);
    const isApproval = state.approvals[0]?.agent_id === agentId;
    const isStandard = SLOT_IDS.some((id) => id === agentId);
    const shouldAdd = Boolean(
      currentRepo && isStandard && (busy || isApproval) && !openSlotIds.includes(agentId),
    );
    layout.patchPrefs((prev) => ({
      ...prev,
      terminalOpen: true,
      byRepo:
        shouldAdd && currentRepo
          ? upsertRepoLayoutPrefs(prev.byRepo, currentRepo, {
              openSlotIds: computeNextOpenedSlotIds(openSlotIds, agentId).nextIds,
            })
          : prev.byRepo,
    }));
  };
  const minPaneCount = useMemo(() => computeMinPaneCount(state.agents), [state.agents]);
  const effectivePaneCount = openSlotIds.length;
  const approvalAgent = state.approvals[0]?.agent_id;
  const revealedApproval = prefs.focusedAgentId === approvalAgent ? approvalAgent : undefined;
  const visibleSlots = useMemo(
    () =>
      buildOpenSlots({
        agents: state.agents,
        openSlotIds,
        defaultPreset: prefs.selectedPreset,
        previewSlotId: prefs.previewSlotId,
        approvalAgent: revealedApproval,
        focusedAgent: prefs.focusedAgentId,
      }),
    [
      openSlotIds,
      prefs.selectedPreset,
      prefs.previewSlotId,
      state.agents,
      revealedApproval,
      prefs.focusedAgentId,
    ],
  );
  const { focusedAgentId, setFocusedAgentId } = prefs;
  useLayoutEffect(() => {
    const first = visibleSlots[0];
    if (
      first &&
      !isAgentOsProcessId(focusedAgentId) &&
      !visibleSlots.some((slot) => slot.agent_id === focusedAgentId)
    ) {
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
          diagnostics={state.diagnostics}
          shutdownFailure={state.closeGuard.shutdownFailure}
          onCancel={state.closeGuard.cancelClose}
          onCloseWindowOnly={state.closeGuard.confirmCloseWindowOnly}
          onConfirmForceClose={state.closeGuard.confirmForceClose}
          onConfirmExplicitForceExit={state.closeGuard.confirmExplicitForceExit}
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
      openSlotIds={openSlotIds}
      minPaneCount={minPaneCount}
      effectivePaneCount={effectivePaneCount}
      diffTarget={diffTarget}
    />
  );
}
