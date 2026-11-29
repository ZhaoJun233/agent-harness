import type {
  AgentSlotState,
  ApprovalRequest,
  ScopedWsEvent,
  TaskSpec,
  WorkspaceInfo,
} from "../types/protocol";
import type {
  WorkspaceSlice,
  WorkspaceSummary,
  WorkspacesSnapshotResponse,
} from "../types/workspaces";
import { isSlotBusy, upsertAgent, upsertApproval, upsertTask } from "./useWorkbenchLayout";

export interface MultiWorkspaceStore {
  readonly lastRevision: number;
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly workspaceOrder: readonly string[];
  readonly activeWorkspaceId: string | null;
  readonly recentWorkspaces: readonly string[];
}

export interface WorkspaceHydrationPayload {
  readonly info?: WorkspaceInfo;
  readonly tasks?: readonly TaskSpec[];
  readonly agents?: readonly AgentSlotState[];
  readonly orchestratorRunning?: boolean;
  readonly autoFixEnabled?: boolean;
  readonly approvals?: readonly ApprovalRequest[];
  readonly loaded?: boolean;
}

export const EMPTY_MULTI_WORKSPACE_STORE: MultiWorkspaceStore = {
  lastRevision: 0,
  workspacesById: {},
  workspaceOrder: [],
  activeWorkspaceId: null,
  recentWorkspaces: [],
};

function createSliceFromSummary(summary: WorkspaceSummary): WorkspaceSlice {
  return {
    summary,
    info: null,
    tasks: [],
    agents: [],
    orchestratorRunning: summary.orchestrator_running,
    autoFixEnabled: true,
    approvals: [],
    loaded: false,
  };
}

function mergeExistingSlice(
  prev: WorkspaceSlice,
  summary: WorkspaceSummary,
  recentWorkspaces: readonly string[],
): WorkspaceSlice {
  return {
    ...prev,
    summary: prev.loaded
      ? {
          ...summary,
          active_agents: prev.agents.filter(isSlotBusy).length,
          orchestrator_running: summary.orchestrator_running,
          pending_approvals: prev.approvals.length,
        }
      : summary,
    info: prev.info
      ? {
          ...prev.info,
          branch: summary.branch,
          head_commit: summary.head_commit,
          is_git_repo: summary.is_git_repo,
          recent_workspaces: recentWorkspaces,
        }
      : null,
    orchestratorRunning: summary.orchestrator_running,
  };
}

export function applyWorkspacesSnapshot(
  state: MultiWorkspaceStore,
  snapshot: WorkspacesSnapshotResponse,
): MultiWorkspaceStore {
  if (snapshot.revision < state.lastRevision) {
    return state;
  }
  const nextById: Record<string, WorkspaceSlice> = {};
  const nextOrder: string[] = [];
  for (const summary of snapshot.workspaces) {
    const id = summary.workspace_id;
    nextOrder.push(id);
    const prev = state.workspacesById[id];
    nextById[id] = prev
      ? mergeExistingSlice(prev, summary, snapshot.recent_workspaces)
      : createSliceFromSummary(summary);
  }
  return {
    lastRevision: snapshot.revision,
    workspacesById: nextById,
    workspaceOrder: nextOrder,
    activeWorkspaceId: snapshot.active_workspace_id,
    recentWorkspaces: snapshot.recent_workspaces,
  };
}

function computeHydratedSummary(
  prev: WorkspaceSummary,
  nextInfo: WorkspaceInfo | null,
  nextAgents: readonly AgentSlotState[],
  nextApprovals: readonly ApprovalRequest[],
  opts: { readonly orchestratorRunning: boolean; readonly loaded: boolean },
): WorkspaceSummary {
  return {
    ...prev,
    branch: nextInfo ? nextInfo.branch : prev.branch,
    head_commit: nextInfo ? nextInfo.head_commit : prev.head_commit,
    is_git_repo: nextInfo ? nextInfo.is_git_repo : prev.is_git_repo,
    active_agents: opts.loaded ? nextAgents.filter(isSlotBusy).length : prev.active_agents,
    orchestrator_running: opts.orchestratorRunning,
    pending_approvals: opts.loaded ? nextApprovals.length : prev.pending_approvals,
  };
}

export function applyWorkspaceHydration(
  state: MultiWorkspaceStore,
  workspaceId: string,
  data: WorkspaceHydrationPayload,
): MultiWorkspaceStore {
  const prev = state.workspacesById[workspaceId];
  if (!prev) return state;
  const nextAgents = data.agents ?? prev.agents;
  const nextApprovals = data.approvals ?? prev.approvals;
  const nextOrch = data.orchestratorRunning ?? prev.orchestratorRunning;
  const nextInfo = data.info ?? prev.info;
  const nextLoaded = data.loaded ?? prev.loaded;
  const nextSummary = computeHydratedSummary(prev.summary, nextInfo, nextAgents, nextApprovals, {
    orchestratorRunning: nextOrch,
    loaded: nextLoaded,
  });
  return {
    ...state,
    workspacesById: {
      ...state.workspacesById,
      [workspaceId]: {
        summary: nextSummary,
        info: nextInfo,
        tasks: data.tasks ?? prev.tasks,
        agents: nextAgents,
        orchestratorRunning: nextOrch,
        autoFixEnabled: data.autoFixEnabled ?? prev.autoFixEnabled,
        approvals: nextApprovals,
        loaded: nextLoaded,
      },
    },
  };
}

function reduceScopedSlice(slice: WorkspaceSlice, event: ScopedWsEvent): WorkspaceSlice {
  switch (event.type) {
    case "agent_status": {
      const agents = upsertAgent(slice.agents, event.payload);
      const activeAgents = slice.loaded
        ? agents.filter(isSlotBusy).length
        : Math.max(slice.summary.active_agents, agents.filter(isSlotBusy).length);
      return {
        ...slice,
        agents,
        summary: { ...slice.summary, active_agents: activeAgents },
      };
    }
    case "task_updated":
      return { ...slice, tasks: upsertTask(slice.tasks, event.payload) };
    case "task_deleted":
      return {
        ...slice,
        tasks: slice.tasks.filter((t) => t.task_id !== event.payload.task_id),
      };
    case "approval_required": {
      const approvals = upsertApproval(slice.approvals, event.payload);
      const pendingApprovals = slice.loaded
        ? approvals.length
        : Math.max(slice.summary.pending_approvals, approvals.length);
      return {
        ...slice,
        approvals,
        summary: { ...slice.summary, pending_approvals: pendingApprovals },
      };
    }
    case "approval_resolved": {
      const approvals = slice.approvals.filter((a) => a.request_id !== event.payload.request_id);
      const pendingApprovals = slice.loaded ? approvals.length : slice.summary.pending_approvals;
      return {
        ...slice,
        approvals,
        summary: { ...slice.summary, pending_approvals: pendingApprovals },
      };
    }
    case "workspace_changed":
      return {
        ...slice,
        info: event.payload,
        summary: {
          ...slice.summary,
          repo_root: event.payload.repo_root,
          branch: event.payload.branch,
          head_commit: event.payload.head_commit,
          is_git_repo: event.payload.is_git_repo,
        },
      };
  }
}

export function applyScopedWsEvent(
  state: MultiWorkspaceStore,
  event: ScopedWsEvent,
): MultiWorkspaceStore {
  const prev = state.workspacesById[event.workspace_id];
  if (!prev) return state;
  return {
    ...state,
    recentWorkspaces:
      event.type === "workspace_changed" ? event.payload.recent_workspaces : state.recentWorkspaces,
    workspacesById: {
      ...state.workspacesById,
      [event.workspace_id]: reduceScopedSlice(prev, event),
    },
  };
}
