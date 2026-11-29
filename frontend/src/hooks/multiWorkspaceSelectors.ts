import type { WorkspaceInfo } from "../types/protocol";
import {
  type ActiveWorkspaceWorkSummary,
  type BackgroundApprovalSummary,
  type HealthResponse,
  repoDisplayName,
  type WorkspaceSlice,
  type WorkspaceSummary,
  type WorkspacesSnapshotResponse,
} from "../types/workspaces";
import type { MultiWorkspaceStore } from "./multiWorkspaceReducer";
import { isSlotBusy } from "./useWorkbenchLayout";

export function collectWorkspacesNeedingHydrate(
  snapshot: WorkspacesSnapshotResponse,
  prevById: Readonly<Record<string, WorkspaceSlice>>,
): readonly string[] {
  return snapshot.workspaces
    .filter((w) => {
      const prev = prevById[w.workspace_id];
      if (!prev?.loaded) return true;
      return (
        w.pending_approvals !== prev.approvals.length ||
        w.active_agents !== prev.agents.filter(isSlotBusy).length
      );
    })
    .map((w) => w.workspace_id);
}

export function seedStoreFromHealth(
  state: MultiWorkspaceStore,
  health: HealthResponse,
): MultiWorkspaceStore {
  const active = health.active_workspace;
  if (!active || state.workspaceOrder.length > 0) return state;
  const summary: WorkspaceSummary = {
    workspace_id: active.workspace_id,
    repo_root: active.repo_root,
    branch: active.branch,
    head_commit: active.head_commit,
    is_git_repo: active.is_git_repo,
    active_agents: health.total_active_agents,
    orchestrator_running: false,
    pending_approvals: 0,
  };
  return {
    lastRevision: state.lastRevision,
    workspacesById: {
      [active.workspace_id]: {
        summary,
        info: active,
        tasks: [],
        agents: [],
        orchestratorRunning: false,
        autoFixEnabled: true,
        approvals: [],
        loaded: false,
      },
    },
    workspaceOrder: [active.workspace_id],
    activeWorkspaceId: active.workspace_id,
    recentWorkspaces: active.recent_workspaces,
  };
}

export function selectWorkspaceInfo(
  slice: WorkspaceSlice | null,
  recentWorkspaces: readonly string[],
): WorkspaceInfo | null {
  if (!slice) return null;
  if (slice.info) return { ...slice.info, recent_workspaces: recentWorkspaces };
  return {
    workspace_id: slice.summary.workspace_id,
    repo_root: slice.summary.repo_root,
    branch: slice.summary.branch,
    head_commit: slice.summary.head_commit,
    is_git_repo: slice.summary.is_git_repo,
    recent_workspaces: recentWorkspaces,
  };
}

export function selectBackgroundApprovals(
  state: MultiWorkspaceStore,
): readonly BackgroundApprovalSummary[] {
  const items: BackgroundApprovalSummary[] = [];
  for (const wsId of state.workspaceOrder) {
    if (wsId === state.activeWorkspaceId) continue;
    const slice = state.workspacesById[wsId];
    if (!slice) continue;
    const count = slice.loaded
      ? slice.summary.pending_approvals
      : Math.max(slice.approvals.length, slice.summary.pending_approvals);
    if (count <= 0) continue;
    items.push({
      workspaceId: wsId,
      repoName: repoDisplayName(slice.summary.repo_root),
      approvalCount: count,
      firstApproval: slice.approvals[0] ?? null,
    });
  }
  return items;
}

export function selectActiveWorkspacesSummary(
  state: MultiWorkspaceStore,
): readonly ActiveWorkspaceWorkSummary[] {
  const items: ActiveWorkspaceWorkSummary[] = [];
  for (const wsId of state.workspaceOrder) {
    const slice = state.workspacesById[wsId];
    if (!slice) continue;
    const activeAgents = slice.summary.active_agents;
    const orchestratorRunning = slice.loaded
      ? slice.orchestratorRunning
      : slice.summary.orchestrator_running;
    if (orchestratorRunning || activeAgents > 0) {
      items.push({
        workspaceId: wsId,
        name: repoDisplayName(slice.summary.repo_root),
        repoRoot: slice.summary.repo_root,
        activeAgents,
        orchestratorRunning,
      });
    }
  }
  return items;
}
