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
import { type CloseGuardState, useCloseGuard } from "./useCloseGuard";
import { type BootPhase, useHealthBootstrap } from "./useHealthBootstrap";

export type { BootPhase };

function upsertTask(tasks: readonly TaskSpec[], next: TaskSpec): readonly TaskSpec[] {
  const idx = tasks.findIndex((item) => item.task_id === next.task_id);
  if (idx === -1) return [next, ...tasks];
  return tasks.map((item) => (item.task_id === next.task_id ? next : item));
}

function upsertAgent(
  agents: readonly AgentSlotState[],
  next: AgentSlotState,
): readonly AgentSlotState[] {
  const idx = agents.findIndex((item) => item.agent_id === next.agent_id);
  if (idx === -1) return [...agents, next];
  return agents.map((item) => (item.agent_id === next.agent_id ? next : item));
}

function upsertApproval(
  approvals: readonly ApprovalRequest[],
  next: ApprovalRequest,
): readonly ApprovalRequest[] {
  const idx = approvals.findIndex((item) => item.request_id === next.request_id);
  if (idx === -1) return [...approvals, next];
  return approvals.map((item) => (item.request_id === next.request_id ? next : item));
}

export function isSlotBusy(slot: AgentSlotState): boolean {
  return (
    slot.status === "RUNNING" || slot.status === "WAITING_APPROVAL" || slot.status === "VERIFYING"
  );
}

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
  readonly closeGuard: CloseGuardState;
  readonly retryBootstrap: () => void;
  readonly refreshAll: () => Promise<void>;
  readonly applySwitchedWorkspace: (info: WorkspaceInfo) => void;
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

  const refreshAll = useCallback(async (): Promise<void> => {
    const seq = ++refreshSeqRef.current;
    try {
      const [health, presetList, taskList, agentSnap, approvalList] = await Promise.all([
        api.checkHealth(),
        api.listPresets(),
        api.listTasks(),
        api.getAgents(),
        api.listApprovals(),
      ]);
      if (seq !== refreshSeqRef.current) return;
      repoRootRef.current = health.workspace.repo_root;
      setWorkspace(health.workspace);
      setPresets(presetList);
      setTasks(taskList);
      setAgents(agentSnap.agents);
      setOrchestratorRunning(agentSnap.orchestrator_running);
      setAutoFixEnabled(agentSnap.auto_fix_enabled);
      setApprovals(approvalList);
    } catch (err) {
      if (seq === refreshSeqRef.current) {
        reportError(err);
      }
    }
  }, [api, reportError]);

  const syncAgentSnapshot = useCallback(async (): Promise<void> => {
    const seq = refreshSeqRef.current;
    try {
      const snap = await api.getAgents();
      if (seq !== refreshSeqRef.current) return;
      setAgents(snap.agents);
      setOrchestratorRunning(snap.orchestrator_running);
      setAutoFixEnabled(snap.auto_fix_enabled);
    } catch {
      // 忽略瞬时同步失败，下次事件或重连自动拉齐
    }
  }, [api]);

  const handleBootstrapReady = useCallback((ws: WorkspaceInfo): void => {
    repoRootRef.current = ws.repo_root;
    setWorkspace(ws);
  }, []);

  const bootstrap = useHealthBootstrap(api, handleBootstrapReady);

  const applySwitchedWorkspace = useCallback(
    (info: WorkspaceInfo): void => {
      repoRootRef.current = info.repo_root;
      setWorkspace(info);
      void refreshAll();
    },
    [refreshAll],
  );

  const applyEvent = useCallback(
    (event: WsEvent): void => {
      switch (event.type) {
        case "agent_status":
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
        case "workspace_changed": {
          const prevRoot = repoRootRef.current;
          repoRootRef.current = event.payload.repo_root;
          setWorkspace(event.payload);
          if (prevRoot !== null && prevRoot !== event.payload.repo_root) {
            void refreshAll();
          }
          break;
        }
      }
    },
    [refreshAll, syncAgentSnapshot],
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
    await api.stopOrchestrator();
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
    closeGuard,
    refreshAll,
    applySwitchedWorkspace,
    reportError,
    dismissError,
  };
}
