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
import { createSnapshotCoordinator } from "./snapshotSync";
import { type CloseGuardState, useCloseGuard } from "./useCloseGuard";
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

  const bootstrap = useHealthBootstrap(api, handleBootstrapReady);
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
      if (err instanceof ApiError) {
        setBannerError(err.message);
        return;
      }
      setBannerError(err instanceof Error ? err.message : "发生未知错误");
    },
    [clearWorkspaceData, failOwnership],
  );

  const dismissError = useCallback((): void => {
    setBannerError(null);
  }, []);

  const refreshAll = useCallback((): Promise<void> => {
    const epoch = coordinator.beginRefresh();
    const task = (async () => {
      try {
        const health = await api.checkHealth();
        const mismatch = validateHealthOwnership(health, readExpectedParentPid());
        if (mismatch) {
          coordinator.finishRefresh(epoch, null);
          clearWorkspaceData();
          failOwnership(mismatch);
          return;
        }
        const [presetList, taskList, agentSnap, approvalList] = await Promise.all([
          api.listPresets(),
          api.listTasks(),
          api.getAgents(),
          api.listApprovals(),
        ]);
        const merged = coordinator.finishRefresh(epoch, {
          tasks: taskList,
          agents: agentSnap.agents,
          approvals: approvalList,
        });
        if (!merged) return;
        repoRootRef.current = health.workspace.repo_root;
        setWorkspace(health.workspace);
        setPresets(presetList);
        setTasks(merged.tasks);
        setAgents(merged.agents);
        setOrchestratorRunning(agentSnap.orchestrator_running);
        setAutoFixEnabled(agentSnap.auto_fix_enabled);
        setApprovals(merged.approvals);
      } catch (err) {
        coordinator.finishRefresh(epoch, null);
        reportError(err);
      } finally {
        inFlightRefreshRef.current = null;
      }
    })();
    inFlightRefreshRef.current = task;
    return task;
  }, [api, clearWorkspaceData, coordinator, failOwnership, reportError]);

  const syncAgentSnapshot = useCallback(async (): Promise<void> => {
    const ticket = coordinator.beginAgentSync();
    try {
      const snap = await api.getAgents();
      const nextAgents = coordinator.finishAgentSync(ticket, snap.agents);
      if (!nextAgents) return;
      setAgents(nextAgents);
      setOrchestratorRunning(snap.orchestrator_running);
      setAutoFixEnabled(snap.auto_fix_enabled);
    } catch {
      coordinator.finishAgentSync(ticket, null);
    }
  }, [api, coordinator]);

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
      switch (event.type) {
        case "agent_status":
          setAgents((prev) => upsertAgent(prev, event.payload));
          if (orchestratorRunningRef.current && event.payload.status === "FAILED")
            void syncAgentSnapshot();
          break;
        case "task_updated":
          setTasks((prev) => upsertTask(prev, event.payload));
          break;
        case "task_deleted":
          setTasks((prev) => prev.filter((item) => item.task_id !== event.payload.task_id));
          break;
        case "approval_required":
          setApprovals((prev) => upsertApproval(prev, event.payload));
          break;
        case "approval_resolved":
          setApprovals((prev) =>
            prev.filter((item) => item.request_id !== event.payload.request_id),
          );
          break;
        case "workspace_changed":
          void transitionWorkspace(event.payload);
          break;
      }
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
      onReconnect: () => {
        void refreshAll();
      },
    });
    return () => {
      handle.dispose();
    };
  }, [api.baseUrl, applyEvent, bootstrap.bootPhase, refreshAll]);

  const hasActiveWork = orchestratorRunning || agents.some(isSlotBusy);
  const forceStopAll = useCallback(async (): Promise<void> => {
    const res = await api.stopOrchestrator(5000);
    setOrchestratorRunning(res.orchestrator_running);
  }, [api]);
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
