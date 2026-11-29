import { useCallback, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import type { CliPresetId, WorkspaceInfo } from "../types/protocol";
import type {
  CreateTaskRequest,
  DirectoryBrowseResponse,
  RetryTaskRequest,
} from "../types/requests";

export interface HarnessActionOptions {
  readonly onError: (err: unknown) => void;
  readonly onAfterRefresh: () => Promise<void>;
  readonly onWorkspaceSwitched: (info: WorkspaceInfo) => Promise<void>;
}

export function useHarnessActions(options: HarnessActionOptions) {
  const { onError, onAfterRefresh, onWorkspaceSwitched } = options;
  const api = useMemo(() => createApiClient(), []);
  const busyCountsRef = useRef<Map<string, number>>(new Map());
  const switchInFlightRef = useRef(false);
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
    async <T>(key: string, fn: () => Promise<T>, refresh = true): Promise<T | null> => {
      adjustBusy(key, 1);
      try {
        const result = await fn();
        if (refresh) {
          await onAfterRefresh();
        }
        return result;
      } catch (err) {
        onError(err);
        return null;
      } finally {
        adjustBusy(key, -1);
      }
    },
    [adjustBusy, onAfterRefresh, onError],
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

  const switchWorkspace = useCallback(
    async (repoRoot: string): Promise<WorkspaceInfo | null> => {
      if (switchInFlightRef.current) return null;
      switchInFlightRef.current = true;
      try {
        return await runAction(
          "switch-workspace",
          async () => {
            const updated = await api.switchWorkspace(repoRoot);
            await onWorkspaceSwitched(updated);
            return updated;
          },
          false,
        );
      } finally {
        switchInFlightRef.current = false;
      }
    },
    [api, onWorkspaceSwitched, runAction],
  );

  const createTask = useCallback(
    (body: CreateTaskRequest) => runAction("create-task", () => api.createTask(body)),
    [api, runAction],
  );

  const retryTask = useCallback(
    (taskId: string, body: RetryTaskRequest) =>
      runAction(`retry-${taskId}`, () => api.retryTask(taskId, body)),
    [api, runAction],
  );

  const deleteTask = useCallback(
    (taskId: string) => runAction(`delete-${taskId}`, () => api.deleteTask(taskId)),
    [api, runAction],
  );

  const startOrchestrator = useCallback(
    (agentIds: readonly string[], presetId: CliPresetId, customCmd: string, autoFix: boolean) =>
      runAction("orchestrator-start", () =>
        api.startOrchestrator({
          agent_ids: [...agentIds],
          preset_id: presetId,
          custom_cmd: presetId === "custom" ? customCmd.trim() : null,
          auto_fix: autoFix,
        }),
      ),
    [api, runAction],
  );

  const stopOrchestrator = useCallback(
    () => runAction("orchestrator-stop", () => api.stopOrchestrator()),
    [api, runAction],
  );

  const startManualAgent = useCallback(
    (agentId: string, presetId: CliPresetId, customCmd: string, useWorktree: boolean) =>
      runAction(`start-${agentId}`, () =>
        api.startAgent(agentId, {
          preset_id: presetId,
          custom_cmd: presetId === "custom" ? customCmd.trim() : null,
          use_worktree: useWorktree,
        }),
      ),
    [api, runAction],
  );

  const killAgent = useCallback(
    (agentId: string) => runAction(`kill-${agentId}`, () => api.killAgent(agentId)),
    [api, runAction],
  );

  const resolveApproval = useCallback(
    async (requestId: string, approved: boolean, allowTaskSimilar: boolean) => {
      const key = `approval-${requestId}`;
      adjustBusy(key, 1);
      try {
        const result = await api.resolveApproval(requestId, {
          approved,
          allow_task_similar: allowTaskSimilar,
        });
        await onAfterRefresh();
        return result;
      } catch (err) {
        if (err instanceof ApiError && err.code === "NOT_FOUND") {
          void onAfterRefresh();
        }
        onError(err);
        return null;
      } finally {
        adjustBusy(key, -1);
      }
    },
    [adjustBusy, api, onAfterRefresh, onError],
  );

  return {
    busyKeys,
    hasAnyBusy: busyKeys.size > 0,
    isBusy: (key: string) => busyKeys.has(key),
    browseDirectory,
    switchWorkspace,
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
