import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import { isInstanceMismatchError, readExpectedParentPid } from "../services/apiErrors";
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
} from "./snapshotSync";
import { type CloseGuardState, computeEffectiveActiveWork, useCloseGuard } from "./useCloseGuard";
import { type BootPhase, useHealthBootstrap, validateHealthOwnership } from "./useHealthBootstrap";
import { isSlotBusy, upsertAgent, upsertApproval, upsertTask } from "./useWorkbenchLayout";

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
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [presets, setPresets] = useState<readonly CliPresetStatus[]>([]);
  const [tasks, setTasks] = useState<readonly TaskSpec[]>([]);
  const [agents, setAgents] = useState<readonly AgentSlotState[]>([]);
  const [orchestratorRunning, setOrchestratorRunning] = useState(false);
  const [autoFixEnabled, setAutoFixEnabled] = useState(true);
  const [approvals, setApprovals] = useState<readonly ApprovalRequest[]>([]);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const repoRootRef = useRef<string | null>(null);
  const inFlightRefreshRef = useRef<Promise<void> | null>(null);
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

  const handleBootstrapReady = useCallback((ws: WorkspaceInfo): void => {
    repoRootRef.current = ws.repo_root;
    setWorkspace(ws);
  }, []);

  const bootstrap = useHealthBootstrap(api, handleBootstrapReady, clearWorkspaceData);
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

  const refreshAll = useCallback((): Promise<void> => {
    const epoch = coordinator.beginRefresh();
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
        repoRootRef.current = health.workspace.repo_root;
        setWorkspace(health.workspace);
        setPresets(presetList);
        setTasks(merged.tasks);
        applyAgentsPayload(coordinator.finishAgentsSnapshot(agentTicket, agentSnap));
        agentTicket = null;
        setApprovals(merged.approvals);
      } catch (err) {
        coordinator.finishRefresh(epoch, null);
        reportError(err);
      } finally {
        coordinator.releaseAgentTicket(agentTicket);
        inFlightRefreshRef.current = null;
      }
    })();
    inFlightRefreshRef.current = task;
    return task;
  }, [api, applyAgentsPayload, clearWorkspaceData, coordinator, failOwnership, reportError]);

  const syncAgentSnapshot = useCallback(async (): Promise<void> => {
    const ticket = coordinator.beginAgentSync();
    try {
      applyAgentsPayload(coordinator.finishAgentsSnapshot(ticket, await api.getAgents()));
    } catch {
      coordinator.finishAgentsSnapshot(ticket, null);
    }
  }, [api, applyAgentsPayload, coordinator]);

  const transitionWorkspace = useCallback(
    async (info: WorkspaceInfo): Promise<void> => {
      if (repoRootRef.current === info.repo_root) {
        setWorkspace(info);
        if (inFlightRefreshRef.current) await inFlightRefreshRef.current;
        return;
      }
      const hadPrev = repoRootRef.current !== null;
      repoRootRef.current = info.repo_root;
      setWorkspace(info);
      if (hadPrev) {
        clearWorkspaceData();
        await refreshAll();
      }
    },
    [clearWorkspaceData, refreshAll],
  );

  const applyEvent = useCallback(
    (event: WsEvent): void => {
      coordinator.recordEvent(event);
      dispatchWsEvent(event, {
        onAgentStatus: (slot) => {
          setAgents((prev) => upsertAgent(prev, slot));
          if (orchestratorRunningRef.current && slot.status === "FAILED") void syncAgentSnapshot();
        },
        onTaskUpdated: (task) => setTasks((prev) => upsertTask(prev, task)),
        onTaskDeleted: (id) => setTasks((prev) => prev.filter((item) => item.task_id !== id)),
        onApprovalRequired: (req) => setApprovals((prev) => upsertApproval(prev, req)),
        onApprovalResolved: (id) =>
          setApprovals((prev) => prev.filter((item) => item.request_id !== id)),
        onWorkspaceChanged: (ev) => void transitionWorkspace(ev.payload),
      });
    },
    [coordinator, syncAgentSnapshot, transitionWorkspace],
  );

  useEffect(() => {
    if (bootstrap.bootPhase !== "ready") return;
    void refreshAll();
    const handle = createEventsSocket({
      baseUrl: api.baseUrl,
      onEvent: applyEvent,
      onStatusChange: setWsStatus,
      onReconnect: () => void refreshAll(),
    });
    return () => handle.dispose();
  }, [api.baseUrl, applyEvent, bootstrap.bootPhase, refreshAll]);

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
    try {
      const res = await api.stopOrchestrator(5000);
      setOrchestratorRunning(res.orchestrator_running);
    } finally {
      clearWorkspaceData();
    }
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
