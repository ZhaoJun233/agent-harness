import type { z } from "zod";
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
  type WorkspaceInfo,
  WorkspaceInfoSchema,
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
  type HealthResponse,
  HealthResponseSchema,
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
} from "../types/requests";
import {
  ApiError,
  type ClientErrorCode,
  classifyHealthFailure,
  fetchOrNetworkError,
  hasHarnessFingerprint,
  parseErrorResponse,
  readExpectedParentPid,
  readJsonBodyOrThrow,
  throwClassifiedResponseError,
  withTimeoutSignal,
} from "./apiErrors";

export { ApiError, type ClientErrorCode };
export const DEFAULT_API_BASE_URL =
  import.meta.env.VITE_HARNESS_API_URL ?? "http://127.0.0.1:18420";
const DESKTOP_CLIENT_HEADER = "desktop-ui";
const HEALTH_TIMEOUT_MS = 3000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

async function requestJson<T>(
  baseUrl: string,
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("X-Harness-Client", DESKTOP_CLIENT_HEADER);
  const expectedPid = readExpectedParentPid();
  if (expectedPid !== null) {
    headers.set("X-Harness-Parent-Pid", String(expectedPid));
  }
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const { signal, cleanup } = withTimeoutSignal(timeoutMs, init.signal);
  try {
    const response = await fetchOrNetworkError(
      `${baseUrl}${path}`,
      { ...init, headers, signal },
      "无法连接到本地 Harness 后端服务",
    );
    if (!response.ok) {
      try {
        throw await parseErrorResponse(response, signal);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new ApiError(0, "NETWORK_ERROR", "读取后端错误响应超时或已取消");
      }
    }
    const json = await readJsonBodyOrThrow(
      response,
      signal,
      "SCHEMA_ERROR",
      "后端返回非 JSON 响应",
    );
    const parsed = schema.safeParse(json);
    if (!parsed.success)
      throw new ApiError(response.status, "SCHEMA_ERROR", "后端响应结构不符合协议约定");
    return parsed.data;
  } finally {
    cleanup();
  }
}

export function createApiClient(baseUrl = DEFAULT_API_BASE_URL) {
  const base = baseUrl.replace(/\/+$/, "");
  const get = <T>(path: string, schema: z.ZodType<T>): Promise<T> =>
    requestJson(base, path, { method: "GET" }, schema);
  const post = <T>(
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> =>
    requestJson(
      base,
      path,
      body === undefined ? { method: "POST" } : { method: "POST", body: JSON.stringify(body) },
      schema,
      timeoutMs,
    );
  const del = <T>(path: string, schema: z.ZodType<T>): Promise<T> =>
    requestJson(base, path, { method: "DELETE" }, schema);

  const checkHealth = async (externalSignal?: AbortSignal): Promise<HealthResponse> => {
    const { signal, cleanup } = withTimeoutSignal(HEALTH_TIMEOUT_MS, externalSignal);
    try {
      const response = await fetchOrNetworkError(
        `${base}/api/health`,
        { signal },
        "本地后端尚未就绪",
      );
      if (!response.ok) {
        await throwClassifiedResponseError(
          response,
          signal,
          classifyHealthFailure,
          "读取健康检查响应超时或已取消",
        );
      }
      const raw = await readJsonBodyOrThrow(
        response,
        signal,
        "PORT_CONFLICT",
        "端口返回非 JSON 响应，疑似端口冲突",
      );
      const parsed = HealthResponseSchema.safeParse(raw);
      if (!parsed.success) {
        if (hasHarnessFingerprint(raw)) {
          throw new ApiError(response.status, "SCHEMA_ERROR", "后端健康检查响应与前端协议不兼容");
        }
        throw new ApiError(response.status, "PORT_CONFLICT", "目标服务缺少 agent-harness 身份指纹");
      }
      return parsed.data;
    } finally {
      cleanup();
    }
  };

  return {
    baseUrl: base,
    checkHealth,
    browseDirectory: (path?: string): Promise<DirectoryBrowseResponse> => {
      const qs = path ? `?path=${encodeURIComponent(path)}` : "";
      return get(`/api/workspace/browse${qs}`, DirectoryBrowseResponseSchema);
    },
    listWorkspaceFiles: (
      path = "",
      worktreeId?: string | null,
    ): Promise<WorkspaceFilesResponse> => {
      const params = new URLSearchParams();
      if (path) params.set("path", path);
      if (worktreeId) params.set("worktree_id", worktreeId);
      const qs = params.toString();
      return get(`/api/workspace/files${qs ? `?${qs}` : ""}`, WorkspaceFilesResponseSchema);
    },
    readWorkspaceFile: (
      path: string,
      worktreeId?: string | null,
    ): Promise<WorkspaceFilePreviewResponse> => {
      const params = new URLSearchParams({ path });
      if (worktreeId) params.set("worktree_id", worktreeId);
      return get(`/api/workspace/file?${params.toString()}`, WorkspaceFilePreviewResponseSchema);
    },
    switchWorkspace: (repoRoot: string): Promise<WorkspaceInfo> =>
      post("/api/workspace", WorkspaceInfoSchema, { repo_root: repoRoot }),
    listPresets: (): Promise<readonly CliPresetStatus[]> =>
      get("/api/presets", PresetListResponseSchema),
    listTasks: (): Promise<readonly TaskSpec[]> => get("/api/tasks", TaskListResponseSchema),
    createTask: (body: CreateTaskRequest): Promise<TaskSpec> =>
      post("/api/tasks", TaskSpecSchema, body),
    retryTask: (taskId: string, body: RetryTaskRequest): Promise<TaskSpec> =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/retry`, TaskSpecSchema, body),
    deleteTask: (taskId: string): Promise<DeleteTaskResponse> =>
      del(`/api/tasks/${encodeURIComponent(taskId)}`, DeleteTaskResponseSchema),
    getTaskLog: (taskId: string): Promise<TaskLogResponse> =>
      get(`/api/tasks/${encodeURIComponent(taskId)}/log`, TaskLogResponseSchema),
    getAgents: (): Promise<AgentsSnapshotResponse> =>
      get("/api/agents", AgentsSnapshotResponseSchema),
    startAgent: (agentId: string, body: StartAgentRequest): Promise<AgentSlotState> =>
      post(`/api/agents/${encodeURIComponent(agentId)}/start`, AgentSlotStateSchema, body),
    killAgent: (agentId: string): Promise<KillAgentResponse> =>
      post(`/api/agents/${encodeURIComponent(agentId)}/kill`, KillAgentResponseSchema),
    startOrchestrator: (body: StartOrchestratorRequest): Promise<OrchestratorStateResponse> =>
      post("/api/orchestrator/start", OrchestratorStateResponseSchema, body),
    stopOrchestrator: (timeoutMs?: number): Promise<OrchestratorStateResponse> =>
      post("/api/orchestrator/stop", OrchestratorStateResponseSchema, undefined, timeoutMs),
    getWorktreeDiff: (worktreeId: string): Promise<WorktreeDiffResponse> =>
      get(`/api/worktrees/${encodeURIComponent(worktreeId)}/diff`, WorktreeDiffResponseSchema),
    mergeWorktree: (worktreeId: string): Promise<MergeResult> =>
      post(`/api/worktrees/${encodeURIComponent(worktreeId)}/merge`, MergeResultSchema),
    removeWorktree: (worktreeId: string): Promise<RemoveWorktreeResponse> =>
      del(`/api/worktrees/${encodeURIComponent(worktreeId)}`, RemoveWorktreeResponseSchema),
    listApprovals: (): Promise<readonly ApprovalRequest[]> =>
      get("/api/approvals", ApprovalListResponseSchema),
    resolveApproval: (requestId: string, body: ResolveApprovalRequest): Promise<ApprovalRequest> =>
      post(`/api/approvals/${encodeURIComponent(requestId)}`, ApprovalRequestSchema, body),
  } as const;
}

export type HarnessApiClient = ReturnType<typeof createApiClient>;
