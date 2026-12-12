import {
  type AgentSlotState,
  AgentSlotStateSchema,
  type ApprovalRequest,
  ApprovalRequestSchema,
  type CliPresetStatus,
  type MergeResult,
  MergeResultSchema,
  type TaskSpec,
  TaskSpecSchema,
} from "../types/protocol";
import {
  type AgentsSnapshotResponse,
  AgentsSnapshotResponseSchema,
  ApprovalListResponseSchema,
  type CreateTaskRequest,
  type DeleteTaskResponse,
  DeleteTaskResponseSchema,
  type DirectoryBrowseResponse,
  DirectoryBrowseResponseSchema,
  type KillAgentResponse,
  KillAgentResponseSchema,
  type OrchestratorStateResponse,
  OrchestratorStateResponseSchema,
  PresetListResponseSchema,
  type RemoveWorktreeResponse,
  RemoveWorktreeResponseSchema,
  type ResolveApprovalRequest,
  type RetryTaskRequest,
  type StartAgentRequest,
  type StartOrchestratorRequest,
  TaskListResponseSchema,
  type TaskLogResponse,
  TaskLogResponseSchema,
  type WorkspaceFilePreviewResponse,
  WorkspaceFilePreviewResponseSchema,
  type WorkspaceFilesResponse,
  WorkspaceFilesResponseSchema,
  type WorktreeDiffResponse,
  WorktreeDiffResponseSchema,
  type WriteWorkspaceFileRequest,
  type WriteWorkspaceFileResponse,
  WriteWorkspaceFileResponseSchema,
} from "../types/requests";
import {
  type CloseWorkspaceResponse,
  CloseWorkspaceResponseSchema,
  OpenWorkspaceRequestSchema,
  type WorkspacesSnapshotResponse,
  WorkspacesSnapshotResponseSchema,
} from "../types/workspaces";
import { ApiError } from "./apiErrors";
import { createTransport, DEFAULT_API_BASE_URL } from "./apiTransport";
import { createPreviewApi } from "./previewApi";

export { ApiError, DEFAULT_API_BASE_URL };

function wsPath(wsId: string, suffix: string): string {
  return `/api/workspaces/${encodeURIComponent(wsId)}${suffix}`;
}

export function createApiClient(baseUrl = DEFAULT_API_BASE_URL) {
  const transport = createTransport(baseUrl);
  const { baseUrl: base, checkHealth, get, post, put, del } = transport;

  return {
    baseUrl: base,
    checkHealth,
    ...createPreviewApi(transport),
    browseDirectory: (path?: string): Promise<DirectoryBrowseResponse> => {
      const qs = path ? `?path=${encodeURIComponent(path)}` : "";
      return get(`/api/workspace/browse${qs}`, DirectoryBrowseResponseSchema);
    },
    listPresets: (): Promise<readonly CliPresetStatus[]> =>
      get("/api/presets", PresetListResponseSchema),
    listWorkspaces: (): Promise<WorkspacesSnapshotResponse> =>
      get("/api/workspaces", WorkspacesSnapshotResponseSchema),
    openWorkspace: (repoRoot: string): Promise<WorkspacesSnapshotResponse> =>
      post(
        "/api/workspaces",
        WorkspacesSnapshotResponseSchema,
        OpenWorkspaceRequestSchema.parse({ repo_root: repoRoot }),
      ),
    focusWorkspace: (wsId: string): Promise<WorkspacesSnapshotResponse> =>
      post(wsPath(wsId, "/focus"), WorkspacesSnapshotResponseSchema),
    closeWorkspace: (wsId: string): Promise<CloseWorkspaceResponse> =>
      del(wsPath(wsId, ""), CloseWorkspaceResponseSchema),

    listWorkspaceFiles: (
      wsId: string,
      path = "",
      worktreeId?: string | null,
    ): Promise<WorkspaceFilesResponse> => {
      const params = new URLSearchParams();
      if (path) params.set("path", path);
      if (worktreeId) params.set("worktree_id", worktreeId);
      const qs = params.toString();
      return get(wsPath(wsId, `/files${qs ? `?${qs}` : ""}`), WorkspaceFilesResponseSchema);
    },
    readWorkspaceFile: (
      wsId: string,
      path: string,
      worktreeId?: string | null,
    ): Promise<WorkspaceFilePreviewResponse> => {
      const params = new URLSearchParams({ path });
      if (worktreeId) params.set("worktree_id", worktreeId);
      return get(wsPath(wsId, `/file?${params.toString()}`), WorkspaceFilePreviewResponseSchema);
    },
    writeWorkspaceFile: (
      wsId: string,
      input: WriteWorkspaceFileRequest,
    ): Promise<WriteWorkspaceFileResponse> =>
      put(wsPath(wsId, "/file"), WriteWorkspaceFileResponseSchema, input),
    listTasks: (wsId: string): Promise<readonly TaskSpec[]> =>
      get(wsPath(wsId, "/tasks"), TaskListResponseSchema),
    createTask: (wsId: string, body: CreateTaskRequest): Promise<TaskSpec> =>
      post(wsPath(wsId, "/tasks"), TaskSpecSchema, body),
    retryTask: (wsId: string, taskId: string, body: RetryTaskRequest = {}): Promise<TaskSpec> =>
      post(wsPath(wsId, `/tasks/${encodeURIComponent(taskId)}/retry`), TaskSpecSchema, body),
    deleteTask: (wsId: string, taskId: string): Promise<DeleteTaskResponse> =>
      del(wsPath(wsId, `/tasks/${encodeURIComponent(taskId)}`), DeleteTaskResponseSchema),
    getTaskLog: (wsId: string, taskId: string): Promise<TaskLogResponse> =>
      get(wsPath(wsId, `/tasks/${encodeURIComponent(taskId)}/log`), TaskLogResponseSchema),
    getAgents: (wsId: string): Promise<AgentsSnapshotResponse> =>
      get(wsPath(wsId, "/agents"), AgentsSnapshotResponseSchema),
    startAgent: (
      wsId: string,
      agentId: string,
      body: StartAgentRequest = {},
    ): Promise<AgentSlotState> =>
      post(
        wsPath(wsId, `/agents/${encodeURIComponent(agentId)}/start`),
        AgentSlotStateSchema,
        body,
      ),
    killAgent: (wsId: string, agentId: string): Promise<KillAgentResponse> =>
      post(wsPath(wsId, `/agents/${encodeURIComponent(agentId)}/kill`), KillAgentResponseSchema),
    startOrchestrator: (
      wsId: string,
      body: StartOrchestratorRequest = {},
    ): Promise<OrchestratorStateResponse> =>
      post(wsPath(wsId, "/orchestrator/start"), OrchestratorStateResponseSchema, body),
    stopOrchestrator: (wsId: string, timeoutMs?: number): Promise<OrchestratorStateResponse> =>
      post(
        wsPath(wsId, "/orchestrator/stop"),
        OrchestratorStateResponseSchema,
        undefined,
        timeoutMs,
      ),
    getWorktreeDiff: (wsId: string, worktreeId: string): Promise<WorktreeDiffResponse> =>
      get(
        wsPath(wsId, `/worktrees/${encodeURIComponent(worktreeId)}/diff`),
        WorktreeDiffResponseSchema,
      ),
    mergeWorktree: (wsId: string, worktreeId: string): Promise<MergeResult> =>
      post(wsPath(wsId, `/worktrees/${encodeURIComponent(worktreeId)}/merge`), MergeResultSchema),
    removeWorktree: (wsId: string, worktreeId: string): Promise<RemoveWorktreeResponse> =>
      del(
        wsPath(wsId, `/worktrees/${encodeURIComponent(worktreeId)}`),
        RemoveWorktreeResponseSchema,
      ),
    listApprovals: (wsId: string): Promise<readonly ApprovalRequest[]> =>
      get(wsPath(wsId, "/approvals"), ApprovalListResponseSchema),
    resolveApproval: (
      wsId: string,
      requestId: string,
      body: ResolveApprovalRequest,
    ): Promise<ApprovalRequest> =>
      post(
        wsPath(wsId, `/approvals/${encodeURIComponent(requestId)}`),
        ApprovalRequestSchema,
        body,
      ),
  } as const;
}

export type LockbayApiClient = ReturnType<typeof createApiClient>;
