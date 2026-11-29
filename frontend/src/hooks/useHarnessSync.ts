import { useCallback, useEffect, useRef } from "react";
import type { HarnessApiClient } from "../services/apiClient";
import { readExpectedParentPid } from "../services/apiErrors";
import type { WorkspaceInfo } from "../types/protocol";
import type {
  AgentsSnapshotPayload,
  createSnapshotCoordinator,
  HarnessSnapshot,
} from "./snapshotSync";
import { validateHealthOwnership } from "./useHealthBootstrap";

const AGENT_SYNC_THROTTLE_MS = 1500;

export interface UseHarnessSyncOptions {
  readonly api: HarnessApiClient;
  readonly coordinator: ReturnType<typeof createSnapshotCoordinator>;
  readonly revision: { readonly current: number };
  readonly applyWorkspace: (next: WorkspaceInfo, expectedRevision?: number) => void;
  readonly clearWorkspaceData: () => void;
  readonly failOwnership: (reason: string) => void;
  readonly reportError: (err: unknown) => void;
  readonly applyAgentsPayload: (next: AgentsSnapshotPayload | null) => void;
  readonly applyMergedSnapshot: (merged: HarnessSnapshot) => void;
}

export function useHarnessSync(options: UseHarnessSyncOptions) {
  const {
    api,
    coordinator,
    revision,
    applyWorkspace,
    clearWorkspaceData,
    failOwnership,
    reportError,
    applyAgentsPayload,
    applyMergedSnapshot,
  } = options;

  const inFlightRefreshRef = useRef<Promise<void> | null>(null);
  const agentSyncInFlightRef = useRef(false);
  const agentSyncDirtyRef = useRef(false);
  const lastAgentSyncAtRef = useRef(0);
  const agentSyncTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (agentSyncTimerRef.current !== null) {
        window.clearTimeout(agentSyncTimerRef.current);
        agentSyncTimerRef.current = null;
      }
    };
  }, []);

  const refreshAll = useCallback((): Promise<void> => {
    const epoch = coordinator.beginRefresh();
    const startRevision = revision.current;
    const task = (async () => {
      let agentTicket: ReturnType<typeof coordinator.beginAgentSync> | null = null;
      try {
        const health = await api.checkHealth();
        const mismatch = validateHealthOwnership(health, readExpectedParentPid());
        if (mismatch) {
          coordinator.finishRefresh(epoch, null);
          clearWorkspaceData();
          failOwnership(mismatch);
          return;
        }
        agentTicket = coordinator.beginAgentSync();
        const [presetList, taskList, agentSnap, approvalList] = await Promise.all([
          api.listPresets(),
          api.listTasks(),
          api.getAgents(),
          api.listApprovals(),
        ]);
        const merged = coordinator.finishRefresh(epoch, {
          tasks: taskList,
          agents: [],
          approvals: approvalList,
        });
        if (!merged) return;
        applyWorkspace(health.workspace, startRevision);
        applyMergedSnapshot(merged);
        applyAgentsPayload(coordinator.finishAgentsSnapshot(agentTicket, agentSnap));
        agentTicket = null;
        return presetList;
      } catch (err) {
        coordinator.finishRefresh(epoch, null);
        reportError(err);
        return undefined;
      } finally {
        coordinator.releaseAgentTicket(agentTicket);
      }
    })()
      .then((presetList) => {
        if (presetList) {
          onPresetsRef.current(presetList);
        }
      })
      .finally(() => {
        if (coordinator.isCurrentRefresh(epoch)) inFlightRefreshRef.current = null;
      });
    inFlightRefreshRef.current = task;
    return task;
  }, [
    api,
    applyAgentsPayload,
    applyMergedSnapshot,
    applyWorkspace,
    clearWorkspaceData,
    coordinator,
    failOwnership,
    reportError,
    revision,
  ]);

  const onPresetsRef = useRef<(list: Awaited<ReturnType<HarnessApiClient["listPresets"]>>) => void>(
    () => {},
  );

  const syncAgentSnapshot = useCallback(async (): Promise<void> => {
    if (agentSyncInFlightRef.current) {
      agentSyncDirtyRef.current = true;
      return;
    }
    agentSyncInFlightRef.current = true;
    agentSyncDirtyRef.current = false;
    lastAgentSyncAtRef.current = Date.now();
    const ticket = coordinator.beginAgentSync();
    try {
      applyAgentsPayload(coordinator.finishAgentsSnapshot(ticket, await api.getAgents()));
    } catch {
      coordinator.finishAgentsSnapshot(ticket, null);
    } finally {
      agentSyncInFlightRef.current = false;
      if (agentSyncDirtyRef.current) {
        agentSyncDirtyRef.current = false;
        void syncAgentSnapshot();
      }
    }
  }, [api, applyAgentsPayload, coordinator]);

  const requestAgentSync = useCallback((): void => {
    const elapsed = Date.now() - lastAgentSyncAtRef.current;
    if (agentSyncInFlightRef.current || elapsed < AGENT_SYNC_THROTTLE_MS) {
      if (agentSyncTimerRef.current === null) {
        const waitMs = Math.max(AGENT_SYNC_THROTTLE_MS - elapsed, AGENT_SYNC_THROTTLE_MS);
        agentSyncTimerRef.current = window.setTimeout(() => {
          agentSyncTimerRef.current = null;
          requestAgentSync();
        }, waitMs);
      }
      return;
    }
    if (agentSyncTimerRef.current !== null) {
      window.clearTimeout(agentSyncTimerRef.current);
      agentSyncTimerRef.current = null;
    }
    void syncAgentSnapshot();
  }, [syncAgentSnapshot]);

  return {
    inFlightRefreshRef,
    onPresetsRef,
    refreshAll,
    syncAgentSnapshot,
    requestAgentSync,
  };
}
