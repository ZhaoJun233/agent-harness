import type { z } from "zod";
import {
  type AgentSlotState,
  AgentSlotStateSchema,
  type ApprovalRequest,
  ApprovalRequestSchema,
  type CliPresetStatus,
  type ErrorCode,
  ErrorResponseSchema,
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
  type WorktreeDiffResponse,
  WorktreeDiffResponseSchema,
} from "../types/requests";

export const DEFAULT_API_BASE_URL =
  import.meta.env.VITE_HARNESS_API_URL ?? "http://127.0.0.1:18420";
const DESKTOP_CLIENT_HEADER = "desktop-ui";

export type ClientErrorCode = ErrorCode | "NETWORK_ERROR" | "SCHEMA_ERROR" | "PORT_CONFLICT";

export class ApiError extends Error {
  readonly status: number;
  readonly code: ClientErrorCode;

  constructor(status: number, code: ClientErrorCode, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function parseErrorResponse(response: Response): Promise<ApiError> {
  try {
    const raw: unknown = await response.json();
    const parsed = ErrorResponseSchema.safeParse(raw);
    if (parsed.success) {
      return new ApiError(response.status, parsed.data.code, parsed.data.message);
    }
  } catch {
    // 非 JSON 错误体按 HTTP 状态兜底
  }
  return new ApiError(response.status, "INTERNAL_ERROR", `HTTP ${response.status}`);
}

async function requestJson<T>(
  baseUrl: string,
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("X-Harness-Client", DESKTOP_CLIENT_HEADER);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "无法连接到本地 Harness 后端服务");
  }
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const json: unknown = await response.json();
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError(response.status, "SCHEMA_ERROR", "后端响应结构不符合协议约定");
  }
  return parsed.data;
}

export function createApiClient(baseUrl = DEFAULT_API_BASE_URL) {
  const base = baseUrl.replace(/\/+$/, "");
  const get = <T>(path: string, schema: z.ZodType<T>): Promise<T> =>
    requestJson(base, path, { method: "GET" }, schema);
  const post = <T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> =>
    requestJson(base, path, { method: "POST", body: JSON.stringify(body) }, schema);
  const del = <T>(path: string, schema: z.ZodType<T>): Promise<T> =>
    requestJson(base, path, { method: "DELETE" }, schema);

  const checkHealth = async (): Promise<HealthResponse> => {
    let response: Response;
    try {
      response = await fetch(`${base}/api/health`);
    } catch {
      throw new ApiError(0, "NETWORK_ERROR", "本地后端尚未就绪");
    }
    if (!response.ok) {
      throw new ApiError(
        response.status,
        "PORT_CONFLICT",
        `端口已被其他服务占用（HTTP ${response.status}）`,
      );
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new ApiError(response.status, "PORT_CONFLICT", "端口返回非 JSON 响应，疑似端口冲突");
    }
    const parsed = HealthResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiError(response.status, "PORT_CONFLICT", "目标服务缺少 agent-harness 身份指纹");
    }
    return parsed.data;
  };

  return {
    baseUrl: base,
    checkHealth,
    browseDirectory: (path?: string): Promise<DirectoryBrowseResponse> => {
      const qs = path ? `?path=${encodeURIComponent(path)}` : "";
      return get(`/api/workspace/browse${qs}`, DirectoryBrowseResponseSchema);
    },
    switchWorkspace: (repoRoot: string): Promise<WorkspaceInfo> =>
      post("/api/workspace", { repo_root: repoRoot }, WorkspaceInfoSchema),
    listPresets: (): Promise<readonly CliPresetStatus[]> =>
      get("/api/presets", PresetListResponseSchema),
    listTasks: (): Promise<readonly TaskSpec[]> => get("/api/tasks", TaskListResponseSchema),
    createTask: (body: CreateTaskRequest): Promise<TaskSpec> =>
      post("/api/tasks", body, TaskSpecSchema),
    retryTask: (taskId: string, body: RetryTaskRequest): Promise<TaskSpec> =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/retry`, body, TaskSpecSchema),
    deleteTask: (taskId: string): Promise<DeleteTaskResponse> =>
      del(`/api/tasks/${encodeURIComponent(taskId)}`, DeleteTaskResponseSchema),
    getTaskLog: (taskId: string): Promise<TaskLogResponse> =>
      get(`/api/tasks/${encodeURIComponent(taskId)}/log`, TaskLogResponseSchema),
    getAgents: (): Promise<AgentsSnapshotResponse> =>
      get("/api/agents", AgentsSnapshotResponseSchema),
    startAgent: (agentId: string, body: StartAgentRequest): Promise<AgentSlotState> =>
      post(`/api/agents/${encodeURIComponent(agentId)}/start`, body, AgentSlotStateSchema),
    killAgent: (agentId: string): Promise<KillAgentResponse> =>
      post(`/api/agents/${encodeURIComponent(agentId)}/kill`, {}, KillAgentResponseSchema),
    startOrchestrator: (body: StartOrchestratorRequest): Promise<OrchestratorStateResponse> =>
      post("/api/orchestrator/start", body, OrchestratorStateResponseSchema),
    stopOrchestrator: (): Promise<OrchestratorStateResponse> =>
      post("/api/orchestrator/stop", {}, OrchestratorStateResponseSchema),
    getWorktreeDiff: (worktreeId: string): Promise<WorktreeDiffResponse> =>
      get(`/api/worktrees/${encodeURIComponent(worktreeId)}/diff`, WorktreeDiffResponseSchema),
    mergeWorktree: (worktreeId: string): Promise<MergeResult> =>
      post(`/api/worktrees/${encodeURIComponent(worktreeId)}/merge`, {}, MergeResultSchema),
    removeWorktree: (worktreeId: string): Promise<RemoveWorktreeResponse> =>
      del(`/api/worktrees/${encodeURIComponent(worktreeId)}`, RemoveWorktreeResponseSchema),
    listApprovals: (): Promise<readonly ApprovalRequest[]> =>
      get("/api/approvals", ApprovalListResponseSchema),
    resolveApproval: (requestId: string, body: ResolveApprovalRequest): Promise<ApprovalRequest> =>
      post(`/api/approvals/${encodeURIComponent(requestId)}`, body, ApprovalRequestSchema),
  } as const;
}

export type HarnessApiClient = ReturnType<typeof createApiClient>;
