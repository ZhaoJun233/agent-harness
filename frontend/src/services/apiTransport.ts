import type { z } from "zod";
import { type HealthResponse, HealthResponseSchema } from "../types/workspaces";
import {
  ApiError,
  classifyHealthFailure,
  fetchOrNetworkError,
  hasLockbayFingerprint,
  isAuthBarrierActive,
  parseErrorResponse,
  readExpectedParentPid,
  readJsonBodyOrThrow,
  readRuntimeAuthToken,
  throwClassifiedResponseError,
  withTimeoutSignal,
} from "./apiErrors";

export const DEFAULT_API_BASE_URL =
  import.meta.env.VITE_LOCKBAY_API_URL ??
  import.meta.env.VITE_HARNESS_API_URL ??
  "http://127.0.0.1:18420";
const DESKTOP_CLIENT_HEADER = "desktop-ui";
const HEALTH_TIMEOUT_MS = 3000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

function buildControlPlaneHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("X-Lockbay-Client", DESKTOP_CLIENT_HEADER);
  const token = readRuntimeAuthToken();
  if (token !== null && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  const expectedPid = readExpectedParentPid();
  if (expectedPid !== null) {
    headers.set("X-Lockbay-Parent-Pid", String(expectedPid));
  }
  return headers;
}

export async function requestJson<T>(
  baseUrl: string,
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  if (isAuthBarrierActive()) {
    throw new ApiError(401, "UNAUTHORIZED", "等待桌面壳完成归属校验并注入控制面令牌");
  }
  const headers = buildControlPlaneHeaders(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const { signal, cleanup } = withTimeoutSignal(timeoutMs, init.signal);
  try {
    const response = await fetchOrNetworkError(
      `${baseUrl}${path}`,
      { ...init, headers, signal },
      "无法连接到本地 Lockbay 后端服务",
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
    if (!parsed.success) {
      throw new ApiError(response.status, "SCHEMA_ERROR", "后端响应结构不符合协议约定");
    }
    return parsed.data;
  } finally {
    cleanup();
  }
}

async function checkHealthRequest(
  baseUrl: string,
  externalSignal?: AbortSignal,
): Promise<HealthResponse> {
  const { signal, cleanup } = withTimeoutSignal(HEALTH_TIMEOUT_MS, externalSignal);
  try {
    const response = await fetchOrNetworkError(
      `${baseUrl}/api/health`,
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
      if (hasLockbayFingerprint(raw)) {
        throw new ApiError(response.status, "SCHEMA_ERROR", "后端健康检查响应与前端协议不兼容");
      }
      throw new ApiError(response.status, "PORT_CONFLICT", "目标服务缺少 Lockbay 身份指纹");
    }
    return parsed.data;
  } finally {
    cleanup();
  }
}

export function createTransport(baseUrl = DEFAULT_API_BASE_URL) {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    baseUrl: base,
    checkHealth: (externalSignal?: AbortSignal): Promise<HealthResponse> =>
      checkHealthRequest(base, externalSignal),
    get: <T>(path: string, schema: z.ZodType<T>): Promise<T> =>
      requestJson(base, path, { method: "GET" }, schema),
    post: <T>(path: string, schema: z.ZodType<T>, body?: unknown, timeoutMs?: number): Promise<T> =>
      requestJson(
        base,
        path,
        body === undefined ? { method: "POST" } : { method: "POST", body: JSON.stringify(body) },
        schema,
        timeoutMs,
      ),
    put: <T>(path: string, schema: z.ZodType<T>, body?: unknown, timeoutMs?: number): Promise<T> =>
      requestJson(
        base,
        path,
        body === undefined ? { method: "PUT" } : { method: "PUT", body: JSON.stringify(body) },
        schema,
        timeoutMs,
      ),
    patch: <T>(
      path: string,
      schema: z.ZodType<T>,
      body?: unknown,
      timeoutMs?: number,
    ): Promise<T> =>
      requestJson(
        base,
        path,
        body === undefined ? { method: "PATCH" } : { method: "PATCH", body: JSON.stringify(body) },
        schema,
        timeoutMs,
      ),
    del: <T>(path: string, schema: z.ZodType<T>): Promise<T> =>
      requestJson(base, path, { method: "DELETE" }, schema),
  } as const;
}
