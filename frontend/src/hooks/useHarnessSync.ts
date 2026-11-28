import { useCallback, useRef } from "react";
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
  const lastAgentSyncAtRef = useRef(0);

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
    if (agentSyncInFlightRef.current) return;
    agentSyncInFlightRef.current = true;
    lastAgentSyncAtRef.current = Date.now();
    const ticket = coordinator.beginAgentSync();
    try {
      applyAgentsPayload(coordinator.finishAgentsSnapshot(ticket, await api.getAgents()));
    } catch {
      coordinator.finishAgentsSnapshot(ticket, null);
    } finally {
      agentSyncInFlightRef.current = false;
    }
  }, [api, applyAgentsPayload, coordinator]);

  const requestAgentSync = useCallback((): void => {
    const elapsed = Date.now() - lastAgentSyncAtRef.current;
    if (agentSyncInFlightRef.current || elapsed < AGENT_SYNC_THROTTLE_MS) return;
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
