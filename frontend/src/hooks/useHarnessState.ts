import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import { createEventsSocket, type WsConnectionState } from "../services/wsClient";
import type {
  AgentSlotState,
  ApprovalRequest,
  CliPresetStatus,
  TaskSpec,
  WorkspaceInfo,
  WsEvent,
} from "../types/protocol";
import { replayAgentEvents, replayEventsOnSnapshot } from "./snapshotSync";
import { type CloseGuardState, useCloseGuard } from "./useCloseGuard";
import { type BootPhase, useHealthBootstrap } from "./useHealthBootstrap";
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
  const refreshSeqRef = useRef(0);
  const inFlightRefreshRef = useRef<Promise<void> | null>(null);
  const inFlightEventsRef = useRef<WsEvent[] | null>(null);
  const inFlightAgentEventsRef = useRef<AgentSlotState[] | null>(null);
  const orchestratorRunningRef = useRef(false);
  orchestratorRunningRef.current = orchestratorRunning;

  const reportError = useCallback((err: unknown): void => {
    if (err instanceof ApiError) {
      setBannerError(err.message);
      return;
    }
    setBannerError(err instanceof Error ? err.message : "发生未知错误");
  }, []);

  const dismissError = useCallback((): void => {
    setBannerError(null);
  }, []);

  const clearWorkspaceData = useCallback((): void => {
    setTasks([]);
    setAgents([]);
    setApprovals([]);
    setOrchestratorRunning(false);
  }, []);

  const refreshAll = useCallback((): Promise<void> => {
    const seq = ++refreshSeqRef.current;
    inFlightEventsRef.current = [];
    const task = Promise.all([
      api.checkHealth(),
      api.listPresets(),
      api.listTasks(),
      api.getAgents(),
      api.listApprovals(),
    ])
      .then(([health, presetList, taskList, agentSnap, approvalList]) => {
        if (seq !== refreshSeqRef.current) return;
        const buffered = inFlightEventsRef.current ?? [];
        inFlightEventsRef.current = null;
        const merged = replayEventsOnSnapshot(
          { tasks: taskList, agents: agentSnap.agents, approvals: approvalList },
          buffered,
        );
        repoRootRef.current = health.workspace.repo_root;
        setWorkspace(health.workspace);
        setPresets(presetList);
        setTasks(merged.tasks);
        setAgents(merged.agents);
        setOrchestratorRunning(agentSnap.orchestrator_running);
        setAutoFixEnabled(agentSnap.auto_fix_enabled);
        setApprovals(merged.approvals);
      })
      .catch((err) => {
        if (seq === refreshSeqRef.current) reportError(err);
      })
      .finally(() => {
        if (seq === refreshSeqRef.current) {
          inFlightRefreshRef.current = null;
          inFlightEventsRef.current = null;
        }
      });
    inFlightRefreshRef.current = task;
    return task;
  }, [api, reportError]);

  const syncAgentSnapshot = useCallback(async (): Promise<void> => {
    const seq = refreshSeqRef.current;
    inFlightAgentEventsRef.current = [];
    try {
      const snap = await api.getAgents();
      if (seq !== refreshSeqRef.current) return;
      const buffered = inFlightAgentEventsRef.current ?? [];
      setAgents(replayAgentEvents(snap.agents, buffered));
      setOrchestratorRunning(snap.orchestrator_running);
      setAutoFixEnabled(snap.auto_fix_enabled);
    } catch {
      // 忽略瞬时同步失败，下次事件或重连自动拉齐
    } finally {
      inFlightAgentEventsRef.current = null;
    }
  }, [api]);

  const handleBootstrapReady = useCallback((ws: WorkspaceInfo): void => {
    repoRootRef.current = ws.repo_root;
    setWorkspace(ws);
  }, []);

  const bootstrap = useHealthBootstrap(api, handleBootstrapReady);

  const transitionWorkspace = useCallback(
    async (info: WorkspaceInfo): Promise<void> => {
      if (repoRootRef.current === info.repo_root) {
        setWorkspace(info);
        if (inFlightRefreshRef.current) {
          await inFlightRefreshRef.current;
        }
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
      if (event.type !== "workspace_changed" && inFlightEventsRef.current !== null) {
        inFlightEventsRef.current.push(event);
      }
      switch (event.type) {
        case "agent_status":
          if (inFlightAgentEventsRef.current !== null) {
            inFlightAgentEventsRef.current.push(event.payload);
          }
          setAgents((prev) => upsertAgent(prev, event.payload));
          if (orchestratorRunningRef.current && event.payload.status === "FAILED") {
            void syncAgentSnapshot();
          }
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
    [syncAgentSnapshot, transitionWorkspace],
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
