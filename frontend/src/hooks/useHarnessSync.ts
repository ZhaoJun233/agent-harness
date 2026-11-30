import { useCallback, useEffect, useRef } from "react";
import { ApiError, type HarnessApiClient } from "../services/apiClient";
import { readExpectedParentPid } from "../services/apiErrors";
import type { CliPresetStatus } from "../types/protocol";
import type {
  WorkspaceInfo,
  WorkspaceSummary,
  WorkspacesSnapshotResponse,
} from "../types/workspaces";
import type { AgentSyncTicket, WorkspaceSyncRegistry } from "./snapshotSync";
import { validateHealthOwnership } from "./useHealthBootstrap";
import type { WorkspaceHydrationPayload } from "./useMultiWorkspaceState";

const AGENT_SYNC_THROTTLE_MS = 1500;

interface AgentSyncEntry {
  inFlight: boolean;
  dirty: boolean;
  lastAt: number;
  timer: number | null;
}

export interface UseHarnessSyncOptions {
  readonly api: HarnessApiClient;
  readonly registry: WorkspaceSyncRegistry;
  readonly applySnapshot: (snapshot: WorkspacesSnapshotResponse) => void;
  readonly applyMetadata: (items: readonly (WorkspaceInfo | WorkspaceSummary)[]) => void;
  readonly applyHydration: (wsId: string, data: WorkspaceHydrationPayload) => void;
  readonly clearAll: () => void;
  readonly failOwnership: (reason: string) => void;
  readonly reportError: (err: unknown) => void;
  readonly onPresets: (presets: readonly CliPresetStatus[]) => void;
}

export function useHarnessSync(options: UseHarnessSyncOptions) {
  const {
    api,
    registry,
    applySnapshot,
    applyMetadata,
    applyHydration,
    clearAll,
    failOwnership,
    reportError,
    onPresets,
  } = options;

  const agentSyncMapRef = useRef<Map<string, AgentSyncEntry>>(new Map());
  const onPresetsRef = useRef(onPresets);
  onPresetsRef.current = onPresets;

  useEffect(() => {
    const map = agentSyncMapRef.current;
    return () => {
      for (const entry of map.values()) {
        if (entry.timer !== null) window.clearTimeout(entry.timer);
      }
      map.clear();
    };
  }, []);

  const getSyncEntry = useCallback((wsId: string): AgentSyncEntry => {
    let entry = agentSyncMapRef.current.get(wsId);
    if (!entry) {
      entry = { inFlight: false, dirty: false, lastAt: 0, timer: null };
      agentSyncMapRef.current.set(wsId, entry);
    }
    return entry;
  }, []);

  const pruneSyncEntries = useCallback((validIds: Iterable<string>): void => {
    const keep = new Set(validIds);
    for (const [wsId, entry] of Array.from(agentSyncMapRef.current.entries())) {
      if (keep.has(wsId)) continue;
      if (entry.timer !== null) window.clearTimeout(entry.timer);
      agentSyncMapRef.current.delete(wsId);
    }
  }, []);

  const hydrateWorkspace = useCallback(
    async (wsId: string): Promise<void> => {
      const coord = registry.get(wsId);
      const epoch = coord.beginRefresh();
      let agentTicket: AgentSyncTicket | null = null;
      try {
        agentTicket = coord.beginAgentSync();
        const [taskList, agentSnap, approvalList] = await Promise.all([
          api.listTasks(wsId),
          api.getAgents(wsId),
          api.listApprovals(wsId),
        ]);
        const merged = coord.finishRefresh(epoch, {
          tasks: taskList,
          agents: [],
          approvals: approvalList,
        });
        if (!merged) return;
        const syncedAgents = coord.finishAgentsSnapshot(agentTicket, agentSnap);
        agentTicket = null;
        applyHydration(wsId, {
          tasks: merged.tasks,
          approvals: merged.approvals,
          ...(syncedAgents
            ? {
                agents: syncedAgents.agents,
                orchestratorRunning: syncedAgents.orchestrator_running,
                autoFixEnabled: syncedAgents.auto_fix_enabled,
              }
            : {}),
          loaded: true,
        });
      } catch (err) {
        coord.finishRefresh(epoch, null);
        if (err instanceof ApiError && err.code === "NOT_FOUND") return;
        reportError(err);
      } finally {
        coord.releaseAgentTicket(agentTicket);
      }
    },
    [api, applyHydration, registry, reportError],
  );

  const refreshAll = useCallback(async (): Promise<void> => {
    try {
      const health = await api.checkHealth();
      const mismatch = validateHealthOwnership(health, readExpectedParentPid());
      if (mismatch) {
        registry.clear();
        pruneSyncEntries([]);
        clearAll();
        failOwnership(mismatch);
        return;
      }
      const active = health.active_workspace;
      if (!registry.authority.confirm(active?.metadata_version?.instance, clearAll)) return;
      if (active) applyMetadata([active]);
      const [presetList, wsSnapshot] = await Promise.all([api.listPresets(), api.listWorkspaces()]);
      const instance = wsSnapshot.workspaces.find((w) => w.metadata_version)?.metadata_version
        ?.instance;
      if (!registry.authority.confirm(instance, clearAll)) return;
      onPresetsRef.current(presetList);
      if (!registry.acceptSnapshot(wsSnapshot.revision, "list"))
        return applyMetadata(wsSnapshot.workspaces);
      const wsIds = wsSnapshot.workspaces.map((w) => w.workspace_id);
      registry.retainOnly(wsIds);
      pruneSyncEntries(wsIds);
      applySnapshot(wsSnapshot);
      await Promise.allSettled(wsIds.map((wsId) => hydrateWorkspace(wsId)));
    } catch (err) {
      reportError(err);
    }
  }, [
    api,
    applySnapshot,
    applyMetadata,
    clearAll,
    failOwnership,
    hydrateWorkspace,
    pruneSyncEntries,
    registry,
    reportError,
  ]);

  const syncAgentSnapshot = useCallback(
    async (wsId: string): Promise<void> => {
      const entry = getSyncEntry(wsId);
      if (entry.inFlight) {
        entry.dirty = true;
        return;
      }
      entry.inFlight = true;
      entry.dirty = false;
      entry.lastAt = Date.now();
      const coord = registry.get(wsId);
      const ticket = coord.beginAgentSync();
      try {
        const next = coord.finishAgentsSnapshot(ticket, await api.getAgents(wsId));
        if (next) {
          applyHydration(wsId, {
            agents: next.agents,
            orchestratorRunning: next.orchestrator_running,
            autoFixEnabled: next.auto_fix_enabled,
          });
        }
      } catch {
        coord.finishAgentsSnapshot(ticket, null);
      } finally {
        entry.inFlight = false;
        if (entry.dirty) {
          entry.dirty = false;
          void syncAgentSnapshot(wsId);
        }
      }
    },
    [api, applyHydration, getSyncEntry, registry],
  );

  const requestAgentSync = useCallback(
    (wsId: string): void => {
      const entry = getSyncEntry(wsId);
      const elapsed = Date.now() - entry.lastAt;
      if (entry.inFlight || elapsed < AGENT_SYNC_THROTTLE_MS) {
        if (entry.timer === null) {
          const waitMs = Math.max(AGENT_SYNC_THROTTLE_MS - elapsed, AGENT_SYNC_THROTTLE_MS);
          entry.timer = window.setTimeout(() => {
            entry.timer = null;
            requestAgentSync(wsId);
          }, waitMs);
        }
        return;
      }
      if (entry.timer !== null) {
        window.clearTimeout(entry.timer);
        entry.timer = null;
      }
      void syncAgentSnapshot(wsId);
    },
    [getSyncEntry, syncAgentSnapshot],
  );

  return {
    hydrateWorkspace,
    refreshAll,
    syncAgentSnapshot,
    requestAgentSync,
    pruneSyncEntries,
  };
}
