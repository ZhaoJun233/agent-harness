import { useCallback, useMemo, useState } from "react";
import { createApiClient } from "../services/apiClient";
import type { CliPresetId } from "../types/protocol";
import type {
  CreateTaskRequest,
  DirectoryBrowseResponse,
  RetryTaskRequest,
} from "../types/requests";

export interface HarnessActionOptions {
  readonly onError: (err: unknown) => void;
  readonly onAfterRefresh: () => Promise<void>;
}

export function useHarnessActions(options: HarnessActionOptions) {
  const api = useMemo(() => createApiClient(), []);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const runAction = useCallback(
    async <T>(key: string, fn: () => Promise<T>, refresh = true): Promise<T | null> => {
      setBusyKey(key);
      try {
        const result = await fn();
        if (refresh) {
          await options.onAfterRefresh();
        }
        return result;
      } catch (err) {
        options.onError(err);
        return null;
      } finally {
        setBusyKey(null);
      }
    },
    [options],
  );

  const browseDirectory = useCallback(
    async (path?: string): Promise<DirectoryBrowseResponse | null> => {
      try {
        return await api.browseDirectory(path);
      } catch (err) {
        options.onError(err);
        return null;
      }
    },
    [api, options],
  );

  const switchWorkspace = useCallback(
    (repoRoot: string) => runAction("switch-workspace", () => api.switchWorkspace(repoRoot)),
    [api, runAction],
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
    (agentId: string, presetId: CliPresetId, customCmd: string) =>
      runAction(`start-${agentId}`, () =>
        api.startAgent(agentId, {
          preset_id: presetId,
          custom_cmd: presetId === "custom" ? customCmd.trim() : null,
          use_worktree: true,
        }),
      ),
    [api, runAction],
  );

  const killAgent = useCallback(
    (agentId: string) => runAction(`kill-${agentId}`, () => api.killAgent(agentId)),
    [api, runAction],
  );

  const resolveApproval = useCallback(
    (requestId: string, approved: boolean, allowTaskSimilar: boolean) =>
      runAction(`approval-${requestId}`, () =>
        api.resolveApproval(requestId, { approved, allow_task_similar: allowTaskSimilar }),
      ),
    [api, runAction],
  );

  return {
    busyKey,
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
