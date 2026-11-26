import { type ErrorCode, ErrorResponseSchema } from "../types/protocol";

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

async function readApiErrorBody(response: Response): Promise<ApiError | null> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await response.json());
    if (parsed.success) {
      return new ApiError(response.status, parsed.data.code, parsed.data.message);
    }
  } catch {
    // 非 JSON 响应继续按状态码分流
  }
  return null;
}

export async function parseErrorResponse(response: Response): Promise<ApiError> {
  return (
    (await readApiErrorBody(response)) ??
    new ApiError(response.status, "INTERNAL_ERROR", `HTTP ${response.status}`)
  );
}

export async function classifyHealthFailure(response: Response): Promise<ApiError> {
  const bodyError = await readApiErrorBody(response);
  if (bodyError) return bodyError;
  if (response.status >= 500) {
    return new ApiError(
      response.status,
      "INTERNAL_ERROR",
      `本地后端返回临时错误（HTTP ${response.status}）`,
    );
  }
  return new ApiError(
    response.status,
    "PORT_CONFLICT",
    `端口已被其他服务占用（HTTP ${response.status}）`,
  );
}

export function hasHarnessFingerprint(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    "app" in raw &&
    (raw as { readonly app?: unknown }).app === "agent-harness"
  );
}

export function withTimeoutSignal(
  timeoutMs?: number,
  external?: AbortSignal | null,
): { readonly signal: AbortSignal | null; readonly cleanup: () => void } {
  if (!timeoutMs && !external) return { signal: null, cleanup: () => {} };
  const ctrl = new AbortController();
  const onAbort = (): void => ctrl.abort();
  if (external) {
    if (external.aborted) ctrl.abort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  const timer = timeoutMs ? globalThis.setTimeout(onAbort, timeoutMs) : null;
  const cleanup = (): void => {
    if (timer !== null) globalThis.clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  };
  return { signal: ctrl.signal, cleanup };
}
