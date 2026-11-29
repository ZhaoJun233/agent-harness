import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import { isInstanceMismatchError } from "../services/apiErrors";
import { createEventsSocket, type WsConnectionState } from "../services/wsClient";
import type {
  AgentSlotState,
  ApprovalRequest,
  CliPresetStatus,
  TaskSpec,
  WorkspaceInfo,
  WsEvent,
} from "../types/protocol";
import {
  type AgentsSnapshotPayload,
  createSnapshotCoordinator,
  dispatchWsEvent,
  type HarnessSnapshot,
} from "./snapshotSync";
import { type CloseGuardState, computeEffectiveActiveWork, useCloseGuard } from "./useCloseGuard";
import { useHarnessSync } from "./useHarnessSync";
import { type BootPhase, useHealthBootstrap } from "./useHealthBootstrap";
import { isSlotBusy, upsertAgent, upsertApproval, upsertTask } from "./useWorkbenchLayout";
import { useWorkspaceMetadata } from "./useWorkspaceMetadata";

export type { BootPhase };
export { isSlotBusy };

export interface HarnessStateResult {
  readonly bootPhase: BootPhase;
  readonly bootAttempt: number;
  readonly bootMessage: string;
  readonly wsStatus: WsConnectionState;
  readonly workspace: WorkspaceInfo | null;
  readonly presets: readonly CliPresetStatus[];
  readonly tasks: readonly TaskSpec[];
  readonly agents: readonly AgentSlotState[];
  readonly orchestratorRunning: boolean;
  readonly autoFixEnabled: boolean;
  readonly approvals: readonly ApprovalRequest[];
  readonly hasActiveWork: boolean;
  readonly bannerError: string | null;
  readonly apiBaseUrl: string;
  readonly closeGuard: CloseGuardState;
  readonly retryBootstrap: () => void;
  readonly refreshAll: () => Promise<void>;
  readonly applySwitchedWorkspace: (info: WorkspaceInfo) => Promise<void>;
  readonly reportError: (err: unknown) => void;
  readonly dismissError: () => void;
}

export function useHarnessState(): HarnessStateResult {
  const api = useMemo(() => createApiClient(), []);
  const [wsStatus, setWsStatus] = useState<WsConnectionState>("closed");
  const { workspace, revision, root, apply: applyWorkspace } = useWorkspaceMetadata();
  const [presets, setPresets] = useState<readonly CliPresetStatus[]>([]);
  const [tasks, setTasks] = useState<readonly TaskSpec[]>([]);
  const [agents, setAgents] = useState<readonly AgentSlotState[]>([]);
  const [orchestratorRunning, setOrchestratorRunning] = useState(false);
  const [autoFixEnabled, setAutoFixEnabled] = useState(true);
  const [approvals, setApprovals] = useState<readonly ApprovalRequest[]>([]);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const syncRef = useRef<ReturnType<typeof createSnapshotCoordinator> | null>(null);
  if (syncRef.current === null) syncRef.current = createSnapshotCoordinator();
  const coordinator = syncRef.current;
  const orchestratorRunningRef = useRef(false);
  orchestratorRunningRef.current = orchestratorRunning;

  const clearWorkspaceData = useCallback((): void => {
    setTasks([]);
    setAgents([]);
    setApprovals([]);
    setOrchestratorRunning(false);
  }, []);

  const bootstrap = useHealthBootstrap(api, applyWorkspace, clearWorkspaceData);
  const { failOwnership } = bootstrap;

  const reportError = useCallback(
    (err: unknown): void => {
      if (isInstanceMismatchError(err)) {
        clearWorkspaceData();
        failOwnership(
          "检测到本地 18420 端口已由另一个 Agent Harness 实例占用，当前窗口已断开连接。",
        );
        return;
      }
      setBannerError(
        err instanceof ApiError ? err.message : err instanceof Error ? err.message : "发生未知错误",
      );
    },
    [clearWorkspaceData, failOwnership],
  );

  const dismissError = useCallback((): void => setBannerError(null), []);

  const applyAgentsPayload = useCallback((next: AgentsSnapshotPayload | null): void => {
    if (!next) return;
    setAgents(next.agents);
    setOrchestratorRunning(next.orchestrator_running);
    setAutoFixEnabled(next.auto_fix_enabled);
  }, []);

  const applyMergedSnapshot = useCallback((merged: HarnessSnapshot): void => {
    setTasks(merged.tasks);
    setApprovals(merged.approvals);
  }, []);

  const sync = useHarnessSync({
    api,
    coordinator,
    revision,
    applyWorkspace,
    clearWorkspaceData,
    failOwnership,
    reportError,
    applyAgentsPayload,
    applyMergedSnapshot,
  });
  sync.onPresetsRef.current = setPresets;
  const { refreshAll, syncAgentSnapshot, requestAgentSync, inFlightRefreshRef } = sync;

  const transitionWorkspace = useCallback(
    async (info: WorkspaceInfo): Promise<void> => {
      const previous = root.current;
      applyWorkspace(info);
      if (previous === info.repo_root) {
        if (inFlightRefreshRef.current) await inFlightRefreshRef.current;
        return;
      }
      if (previous !== null) {
        clearWorkspaceData();
        await refreshAll();
      }
    },
    [root, applyWorkspace, clearWorkspaceData, inFlightRefreshRef, refreshAll],
  );

  const applyEvent = useCallback(
    (event: WsEvent): void => {
      coordinator.recordEvent(event);
      dispatchWsEvent(event, {
        onAgentStatus: (slot) => {
          setAgents((prev) => upsertAgent(prev, slot));
          if (orchestratorRunningRef.current && slot.status === "FAILED") {
            void syncAgentSnapshot();
          } else if (!orchestratorRunningRef.current && isSlotBusy(slot)) {
            requestAgentSync();
          }
        },
        onTaskUpdated: (task) => setTasks((prev) => upsertTask(prev, task)),
        onTaskDeleted: (id) => setTasks((prev) => prev.filter((item) => item.task_id !== id)),
        onApprovalRequired: (req) => setApprovals((prev) => upsertApproval(prev, req)),
        onApprovalResolved: (id) =>
          setApprovals((prev) => prev.filter((item) => item.request_id !== id)),
        onWorkspaceChanged: (ev) => void transitionWorkspace(ev.payload),
      });
    },
    [coordinator, requestAgentSync, syncAgentSnapshot, transitionWorkspace],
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
        clearWorkspaceData();
        failOwnership(
          "检测到本地 18420 端口已由另一个 Agent Harness 实例占用，当前窗口已断开连接。",
        );
      },
    });
    return () => handle.dispose();
  }, [api.baseUrl, applyEvent, bootstrap.bootPhase, clearWorkspaceData, failOwnership, refreshAll]);

  const hasActiveWork = computeEffectiveActiveWork(
    bootstrap.bootPhase,
    orchestratorRunning,
    agents,
  );
  const forceStopAll = useCallback(async (): Promise<void> => {
    coordinator.advanceAgentSeq();
    if (bootstrap.bootPhase === "sidecar_failed" || bootstrap.bootPhase === "port_conflict") {
      clearWorkspaceData();
      return;
    }
    const res = await api.stopOrchestrator(5000);
    if (!res.orchestrator_running) clearWorkspaceData();
  }, [api, bootstrap.bootPhase, clearWorkspaceData, coordinator]);
  const closeGuard = useCloseGuard(hasActiveWork, forceStopAll, reportError);

  return {
    ...bootstrap,
    wsStatus,
    workspace,
    presets,
    tasks,
    agents,
    orchestratorRunning,
    autoFixEnabled,
    approvals,
    hasActiveWork,
    bannerError,
    apiBaseUrl: api.baseUrl,
    closeGuard,
    refreshAll,
    applySwitchedWorkspace: transitionWorkspace,
    reportError,
    dismissError,
  };
}
