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

export type BootPhase = "connecting" | "port_conflict" | "ready";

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

function isSlotBusy(slot: AgentSlotState): boolean {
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
  readonly reportError: (err: unknown) => void;
  readonly dismissError: () => void;
}

export function useHarnessState(): HarnessStateResult {
  const api = useMemo(() => createApiClient(), []);
  const [bootPhase, setBootPhase] = useState<BootPhase>("connecting");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootMessage, setBootMessage] = useState("正在连接本地 Harness 引擎...");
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
    try {
      const [health, presetList, taskList, agentSnap, approvalList] = await Promise.all([
        api.checkHealth(),
        api.listPresets(),
        api.listTasks(),
        api.getAgents(),
        api.listApprovals(),
      ]);
      repoRootRef.current = health.workspace.repo_root;
      setWorkspace(health.workspace);
      setPresets(presetList);
      setTasks(taskList);
      setAgents(agentSnap.agents);
      setOrchestratorRunning(agentSnap.orchestrator_running);
      setAutoFixEnabled(agentSnap.auto_fix_enabled);
      setApprovals(approvalList);
    } catch (err) {
      reportError(err);
    }
  }, [api, reportError]);

  const retryBootstrap = useCallback((): void => {
    setBootPhase("connecting");
    setBootAttempt((prev) => prev + 1);
    setBootMessage("正在重新探测本地 Harness 引擎...");
  }, []);

  useEffect(() => {
    if (bootPhase === "ready") return;
    let cancelled = false;
    let timer: number | null = null;

    const handleProbeError = (err: unknown): void => {
      if (cancelled) return;
      if (err instanceof ApiError && err.code === "PORT_CONFLICT") {
        setBootPhase("port_conflict");
        setBootMessage(err.message);
        return;
      }
      setBootAttempt((prev) => prev + 1);
      timer = window.setTimeout(() => {
        void probe();
      }, 800);
    };

    const probe = async (): Promise<void> => {
      try {
        const health = await api.checkHealth();
        if (cancelled) return;
        repoRootRef.current = health.workspace.repo_root;
        setWorkspace(health.workspace);
        setBootPhase("ready");
      } catch (err) {
        handleProbeError(err);
      }
    };

    void probe();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [api, bootPhase]);

  const applyEvent = useCallback(
    (event: WsEvent): void => {
      switch (event.type) {
        case "agent_status":
          setAgents((prev) => upsertAgent(prev, event.payload));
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
    [refreshAll],
  );

  useEffect(() => {
    if (bootPhase !== "ready") return;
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
  }, [api.baseUrl, applyEvent, bootPhase, refreshAll]);

  const hasActiveWork = orchestratorRunning || agents.some(isSlotBusy);
  const forceStopAll = useCallback(async (): Promise<void> => {
    await api.stopOrchestrator();
  }, [api]);
  const closeGuard = useCloseGuard(hasActiveWork, forceStopAll);

  return {
    bootPhase,
    bootAttempt,
    bootMessage,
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
    retryBootstrap,
    refreshAll,
    reportError,
    dismissError,
  };
}
