import { useCallback, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import type { CliPresetId } from "../types/protocol";
import type {
  CreateTaskRequest,
  DirectoryBrowseResponse,
  RetryTaskRequest,
} from "../types/requests";
import {
  type CloseWorkspaceResponse,
  makeBusyKey,
  type WorkspacesSnapshotResponse,
} from "../types/workspaces";

export interface HarnessActionOptions {
  readonly activeWorkspaceId: string | null;
  readonly onError: (err: unknown) => void;
  readonly onAfterRefresh: () => Promise<void>;
  readonly onHydrateWorkspace: (wsId: string) => Promise<void>;
  readonly onWorkspacesUpdated: (snapshot: WorkspacesSnapshotResponse) => Promise<void>;
}

export function useHarnessActions(options: HarnessActionOptions) {
  const { activeWorkspaceId, onError, onAfterRefresh, onHydrateWorkspace, onWorkspacesUpdated } =
    options;
  const api = useMemo(() => createApiClient(), []);
  const busyCountsRef = useRef<Map<string, number>>(new Map());
  const openInFlightRef = useRef(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const adjustBusy = useCallback((key: string, delta: 1 | -1): void => {
    const counts = busyCountsRef.current;
    const nextCount = (counts.get(key) ?? 0) + delta;
    if (nextCount <= 0) {
      counts.delete(key);
    } else {
      counts.set(key, nextCount);
    }
    setBusyKeys(new Set(counts.keys()));
  }, []);

  const runAction = useCallback(
    async <T>(
      key: string,
      fn: () => Promise<T>,
      after?: () => Promise<void>,
    ): Promise<T | null> => {
      adjustBusy(key, 1);
      try {
        const result = await fn();
        if (after) await after();
        return result;
      } catch (err) {
        onError(err);
        return null;
      } finally {
        adjustBusy(key, -1);
      }
    },
    [adjustBusy, onError],
  );

  const runScoped = useCallback(
    <T>(actionKey: string, fn: (wsId: string) => Promise<T>, wsId?: string): Promise<T | null> => {
      const targetWsId = wsId ?? activeWorkspaceId;
      if (!targetWsId) return Promise.resolve(null);
      return runAction(
        makeBusyKey(targetWsId, actionKey),
        () => fn(targetWsId),
        () => onHydrateWorkspace(targetWsId),
      );
    },
    [activeWorkspaceId, onHydrateWorkspace, runAction],
  );

  const browseDirectory = useCallback(
    async (path?: string): Promise<DirectoryBrowseResponse | null> => {
      try {
        return await api.browseDirectory(path);
      } catch (err) {
        onError(err);
        return null;
      }
    },
    [api, onError],
  );

  const openWorkspace = useCallback(
    async (repoRoot: string): Promise<WorkspacesSnapshotResponse | null> => {
      if (openInFlightRef.current) return null;
      openInFlightRef.current = true;
      try {
        return await runAction("open-workspace", async () => {
          const snapshot = await api.openWorkspace(repoRoot);
          await onWorkspacesUpdated(snapshot);
          return snapshot;
        });
      } finally {
        openInFlightRef.current = false;
      }
    },
    [api, onWorkspacesUpdated, runAction],
  );

  const focusWorkspace = useCallback(
    (wsId: string): Promise<WorkspacesSnapshotResponse | null> =>
      runAction(`focus:${wsId}`, async () => {
        const snapshot = await api.focusWorkspace(wsId);
        await onWorkspacesUpdated(snapshot);
        return snapshot;
      }),
    [api, onWorkspacesUpdated, runAction],
  );

  const closeWorkspace = useCallback(
    (wsId: string): Promise<CloseWorkspaceResponse | null> =>
      runAction(`close:${wsId}`, () => api.closeWorkspace(wsId), onAfterRefresh),
    [api, onAfterRefresh, runAction],
  );

  const createTask = useCallback(
    (body: CreateTaskRequest, wsId?: string) =>
      runScoped("create-task", (id) => api.createTask(id, body), wsId),
    [api, runScoped],
  );

  const retryTask = useCallback(
    (taskId: string, body: RetryTaskRequest, wsId?: string) =>
      runScoped(`retry-${taskId}`, (id) => api.retryTask(id, taskId, body), wsId),
    [api, runScoped],
  );

  const deleteTask = useCallback(
    (taskId: string, wsId?: string) =>
      runScoped(`delete-${taskId}`, (id) => api.deleteTask(id, taskId), wsId),
    [api, runScoped],
  );

  const startOrchestrator = useCallback(
    (agentIds: readonly string[], presetId: CliPresetId, customCmd: string, autoFix: boolean) =>
      runScoped("orchestrator-start", (id) =>
        api.startOrchestrator(id, {
          agent_ids: [...agentIds],
          preset_id: presetId,
          custom_cmd: presetId === "custom" ? customCmd.trim() : null,
          auto_fix: autoFix,
        }),
      ),
    [api, runScoped],
  );

  const stopOrchestrator = useCallback(
    (wsId?: string) => runScoped("orchestrator-stop", (id) => api.stopOrchestrator(id), wsId),
    [api, runScoped],
  );

  const startManualAgent = useCallback(
    (
      agentId: string,
      presetId: CliPresetId,
      customCmd: string,
      useWorktree: boolean,
      wsId?: string,
    ) =>
      runScoped(
        `start-${agentId}`,
        (id) =>
          api.startAgent(id, agentId, {
            preset_id: presetId,
            custom_cmd: presetId === "custom" ? customCmd.trim() : null,
            use_worktree: useWorktree,
          }),
        wsId,
      ),
    [api, runScoped],
  );

  const killAgent = useCallback(
    (agentId: string, wsId?: string) =>
      runScoped(`kill-${agentId}`, (id) => api.killAgent(id, agentId), wsId),
    [api, runScoped],
  );

  const resolveApproval = useCallback(
    async (requestId: string, approved: boolean, allowTaskSimilar: boolean, wsId?: string) => {
      const targetWsId = wsId ?? activeWorkspaceId;
      if (!targetWsId) return null;
      const key = makeBusyKey(targetWsId, `approval-${requestId}`);
      adjustBusy(key, 1);
      try {
        const result = await api.resolveApproval(targetWsId, requestId, {
          approved,
          allow_task_similar: allowTaskSimilar,
        });
        await onHydrateWorkspace(targetWsId);
        return result;
      } catch (err) {
        if (err instanceof ApiError && err.code === "NOT_FOUND") {
          void onHydrateWorkspace(targetWsId);
        }
        onError(err);
        return null;
      } finally {
        adjustBusy(key, -1);
      }
    },
    [activeWorkspaceId, adjustBusy, api, onError, onHydrateWorkspace],
  );

  const hasActiveWorkspaceBusy = useMemo(() => {
    for (const key of busyKeys) {
      if (key === "open-workspace" || key.startsWith("focus:")) return true;
      if (activeWorkspaceId !== null && key.startsWith(`${activeWorkspaceId}:`)) return true;
    }
    return false;
  }, [activeWorkspaceId, busyKeys]);

  return {
    busyKeys,
    hasAnyBusy: busyKeys.size > 0,
    hasActiveWorkspaceBusy,
    isBusy: (key: string) => busyKeys.has(key),
    isScopedBusy: (actionKey: string, wsId?: string) => {
      const targetWsId = wsId ?? activeWorkspaceId;
      return targetWsId ? busyKeys.has(makeBusyKey(targetWsId, actionKey)) : false;
    },
    browseDirectory,
    openWorkspace,
    focusWorkspace,
    closeWorkspace,
    createTask,
    retryTask,
    deleteTask,
    startOrchestrator,
    stopOrchestrator,
    startManualAgent,
    killAgent,
    resolveApproval,
  };
}
