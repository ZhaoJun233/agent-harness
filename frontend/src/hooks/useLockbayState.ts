import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import { isInstanceMismatchError } from "../services/apiErrors";
import { createEventsSocket, type WsConnectionState } from "../services/wsClient";
import { isAgentOsWsEvent } from "../types/agentOsPayloads";
import type {
  AgentSlotState,
  ApprovalRequest,
  CliPresetStatus,
  TaskSpec,
  WorkspaceInfo,
  WsEvent,
} from "../types/protocol";
import type {
  ActiveWorkspaceWorkSummary,
  BackgroundApprovalSummary,
  WorkspaceSlice,
} from "../types/workspaces";
import { emitAgentOsEvent } from "./agentOsEventBus";
import { createWorkspaceSyncRegistry } from "./snapshotSync";
import {
  type CloseGuardState,
  computeEffectiveActiveWorkspaces,
  useCloseGuard,
} from "./useCloseGuard";
import { useDaemonDiagnostics } from "./useDaemonDiagnostics";
import { type BootPhase, useHealthBootstrap } from "./useHealthBootstrap";
import { useLockbaySync } from "./useLockbaySync";
import {
  collectWorkspacesNeedingHydrate,
  selectActiveWorkspacesSummary,
  useMultiWorkspaceState,
} from "./useMultiWorkspaceState";
import { isSlotBusy } from "./useWorkbenchLayout";
import type { FocusProjection, FocusUpdate } from "./workspaceFocusOrder";

export type { BootPhase };
export { isSlotBusy };

const OWNERSHIP_CONFLICT_MSG = "当前窗口与 Lockbay 守护进程的归属不匹配，已断开连接。";

export interface LockbayStateResult {
  readonly bootPhase: BootPhase;
  readonly bootAttempt: number;
  readonly bootMessage: string;
  readonly wsStatus: WsConnectionState;
  readonly activeWorkspaceId: string | null;
  readonly workspaceOrder: readonly string[];
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly recentWorkspaces: readonly string[];
  readonly workspace: WorkspaceInfo | null;
  readonly presets: readonly CliPresetStatus[];
  readonly tasks: readonly TaskSpec[];
  readonly agents: readonly AgentSlotState[];
  readonly orchestratorRunning: boolean;
  readonly autoFixEnabled: boolean;
  readonly approvals: readonly ApprovalRequest[];
  readonly backgroundApprovals: readonly BackgroundApprovalSummary[];
  readonly activeWorkspacesSummary: readonly ActiveWorkspaceWorkSummary[];
  readonly hasActiveWork: boolean;
  readonly totalActiveWork: boolean;
  readonly bannerError: string | null;
  readonly apiBaseUrl: string;
  readonly closeGuard: CloseGuardState;
  readonly diagnostics: ReturnType<typeof useDaemonDiagnostics>;
  readonly setDirtyTabCount: (count: number) => void;
  readonly retryBootstrap: () => void;
  readonly refreshAll: () => Promise<void>;
  readonly hydrateWorkspace: (wsId: string) => Promise<void>;
  readonly applyWorkspacesUpdate: (update: FocusUpdate) => Promise<void>;
  readonly reportError: (err: unknown) => void;
  readonly dismissError: () => void;
}

export function useLockbayState(focusOrder?: FocusProjection): LockbayStateResult {
  const api = useMemo(() => createApiClient(), []);
  const [wsStatus, setWsStatus] = useState<WsConnectionState>("closed");
  const [presets, setPresets] = useState<readonly CliPresetStatus[]>([]);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [dirtyTabCount, setDirtyTabCount] = useState(0);

  const multi = useMultiWorkspaceState(focusOrder);
  const { storeRef, applySnapshot, applyMetadata, applyScopedEvent, seedFromHealth } = multi;
  const clearMulti = multi.clearAll;
  const [registry] = useState(createWorkspaceSyncRegistry);

  const clearAll = useCallback((): void => {
    registry.clear();
    clearMulti();
  }, [clearMulti, registry]);
  const bootstrap = useHealthBootstrap(
    api,
    (health) => {
      if (registry.authority.confirm(health.active_workspace?.metadata_version?.instance, clearAll))
        seedFromHealth(health);
    },
    clearAll,
  );
  const { failOwnership } = bootstrap;
  const reportError = useCallback(
    (err: unknown): void => {
      if (isInstanceMismatchError(err)) {
        clearAll();
        failOwnership(OWNERSHIP_CONFLICT_MSG);
        return;
      }
      setBannerError(
        err instanceof ApiError ? err.message : err instanceof Error ? err.message : "发生未知错误",
      );
    },
    [clearAll, failOwnership],
  );
  const dismissError = useCallback((): void => setBannerError(null), []);

  const sync = useLockbaySync({
    api,
    registry,
    applySnapshot,
    applyMetadata,
    applyHydration: multi.applyHydration,
    clearAll,
    failOwnership,
    reportError,
    onPresets: setPresets,
  });
  const { refreshAll, hydrateWorkspace, syncAgentSnapshot, requestAgentSync, pruneSyncEntries } =
    sync;

  const applyWorkspacesUpdate = useCallback(
    async (snapshot: FocusUpdate): Promise<void> => {
      if ("showWorkspaceId" in snapshot) return applySnapshot(snapshot);
      if (!registry.authority.acceptsSnapshot(snapshot.workspaces)) return;
      if (!registry.acceptSnapshot(snapshot.revision, "change"))
        return applyMetadata(snapshot.workspaces);
      const wsIds = snapshot.workspaces.map((w) => w.workspace_id);
      const needsHydrate = collectWorkspacesNeedingHydrate(
        snapshot,
        storeRef.current.workspacesById,
      );
      registry.retainOnly(wsIds);
      pruneSyncEntries(wsIds);
      applySnapshot(snapshot);
      if (needsHydrate.length > 0) {
        await Promise.allSettled(needsHydrate.map((wsId) => hydrateWorkspace(wsId)));
      }
    },
    [applyMetadata, applySnapshot, hydrateWorkspace, pruneSyncEntries, registry, storeRef],
  );

  const triggerAgentResync = useCallback(
    (wsId: string, slot: AgentSlotState): void => {
      const orchRunning = storeRef.current.workspacesById[wsId]?.orchestratorRunning ?? false;
      if (orchRunning && slot.status === "FAILED") void syncAgentSnapshot(wsId);
      else if (!orchRunning && isSlotBusy(slot)) requestAgentSync(wsId);
    },
    [requestAgentSync, storeRef, syncAgentSnapshot],
  );

  const applyEvent = useCallback(
    (event: WsEvent): void => {
      if (!registry.authority.acceptsEvent(event)) return;
      if (isAgentOsWsEvent(event)) {
        emitAgentOsEvent(event);
        return;
      }
      registry.recordEvent(event);
      if (event.type === "workspaces_changed") {
        void applyWorkspacesUpdate(event.payload);
        focusOrder?.observeBroadcast(event.payload);
        return;
      }
      applyScopedEvent(event);
      if (event.type === "agent_status") triggerAgentResync(event.workspace_id, event.payload);
    },
    [applyScopedEvent, applyWorkspacesUpdate, focusOrder, registry, triggerAgentResync],
  );

  useEffect(() => {
    if (bootstrap.bootPhase !== "ready") return;
    void refreshAll();
    const handle = createEventsSocket({
      baseUrl: api.baseUrl,
      onEvent: applyEvent,
      onStatusChange: setWsStatus,
      onReconnect: () => void refreshAll(),
      onOwnershipConflict: () => {
        clearAll();
        failOwnership(OWNERSHIP_CONFLICT_MSG);
      },
    });
    return () => handle.dispose();
  }, [api.baseUrl, applyEvent, bootstrap.bootPhase, clearAll, failOwnership, refreshAll]);

  const effectiveActiveWorkspaces = computeEffectiveActiveWorkspaces(
    bootstrap.bootPhase,
    multi.activeWorkspacesSummary,
  );
  const diagnostics = useDaemonDiagnostics(api.baseUrl, bootstrap.bootPhase === "ready");
  const totalActiveWork = effectiveActiveWorkspaces.length > 0 || diagnostics.active;
  const offline =
    bootstrap.bootPhase === "daemon_failed" || bootstrap.bootPhase === "port_conflict";
  const hasActiveWork = !offline && multi.activeWorkspaceHasWork;
  const forceStopAll = useCallback(async (): Promise<void> => {
    registry.advanceAllAgentSeq();
    if (offline) {
      clearAll();
      return;
    }
    const activeList = selectActiveWorkspacesSummary(storeRef.current);
    const targets = activeList.map((item) => item.workspaceId);
    if (targets.length === 0) return;
    await Promise.allSettled(targets.map((wsId) => api.stopOrchestrator(wsId, 5000)));
    await refreshAll();
  }, [api, offline, clearAll, refreshAll, registry, storeRef]);
  const pending = { dirtyTabCount, diagnostics };
  const closeGuard = useCloseGuard(
    totalActiveWork,
    forceStopAll,
    reportError,
    effectiveActiveWorkspaces,
    pending,
  );

  return {
    ...bootstrap,
    wsStatus,
    ...multi.store,
    workspace: multi.workspace,
    presets,
    tasks: multi.tasks,
    agents: multi.agents,
    orchestratorRunning: multi.orchestratorRunning,
    autoFixEnabled: multi.autoFixEnabled,
    approvals: multi.approvals,
    backgroundApprovals: multi.backgroundApprovals,
    activeWorkspacesSummary: effectiveActiveWorkspaces,
    hasActiveWork,
    totalActiveWork,
    bannerError,
    apiBaseUrl: api.baseUrl,
    closeGuard,
    diagnostics,
    setDirtyTabCount,
    refreshAll,
    hydrateWorkspace,
    applyWorkspacesUpdate,
    reportError,
    dismissError,
  };
}
