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

export async function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function fetchOrNetworkError(
  url: string,
  init: RequestInit,
  networkMsg: string,
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", networkMsg);
  }
}

export async function readJsonBodyOrThrow(
  response: Response,
  signal: AbortSignal | null,
  nonJsonCode: ClientErrorCode,
  nonJsonMsg: string,
): Promise<unknown> {
  try {
    return await awaitWithSignal(response.json(), signal);
  } catch {
    if (signal?.aborted) {
      throw new ApiError(0, "NETWORK_ERROR", "读取后端响应超时或已取消");
    }
    throw new ApiError(response.status, nonJsonCode, nonJsonMsg);
  }
}

async function readApiErrorBody(
  response: Response,
  signal: AbortSignal | null = null,
): Promise<ApiError | null> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await awaitWithSignal(response.json(), signal));
    if (parsed.success) {
      return new ApiError(response.status, parsed.data.code, parsed.data.message);
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // 非 JSON 响应继续按状态码分流
  }
  return null;
}

export async function parseErrorResponse(
  response: Response,
  signal: AbortSignal | null = null,
): Promise<ApiError> {
  return (
    (await readApiErrorBody(response, signal)) ??
    new ApiError(response.status, "INTERNAL_ERROR", `HTTP ${response.status}`)
  );
}

export async function classifyHealthFailure(
  response: Response,
  signal: AbortSignal | null = null,
): Promise<ApiError> {
  const bodyError = await readApiErrorBody(response, signal);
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

export async function throwClassifiedResponseError(
  response: Response,
  signal: AbortSignal | null,
  classifier: (res: Response, sig: AbortSignal | null) => Promise<ApiError>,
  timeoutMsg: string,
): Promise<never> {
  try {
    throw await classifier(response, signal);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(0, "NETWORK_ERROR", timeoutMsg);
  }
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

interface TauriBootGlobals {
  readonly __HARNESS_EXPECTED_PARENT_PID__?: number;
  readonly __HARNESS_SIDECAR_ERROR__?: string;
  readonly __HARNESS_SIDECAR_TERMINATED__?: boolean;
}

export interface InitialSidecarState {
  readonly message: string;
  readonly terminated: boolean;
}

export function readExpectedParentPid(): number | null {
  const pid = (globalThis as unknown as TauriBootGlobals).__HARNESS_EXPECTED_PARENT_PID__;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function readInitialSidecarError(): string | undefined {
  const err = (globalThis as unknown as TauriBootGlobals).__HARNESS_SIDECAR_ERROR__;
  return typeof err === "string" && err.length > 0 ? err : undefined;
}

export function readInitialSidecarState(): InitialSidecarState | null {
  const msg = readInitialSidecarError();
  if (!msg) return null;
  const term = (globalThis as unknown as TauriBootGlobals).__HARNESS_SIDECAR_TERMINATED__;
  return { message: msg, terminated: term !== false };
}

export function isInstanceMismatchError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status === 409 &&
    readExpectedParentPid() !== null &&
    err.message.includes("different desktop window")
  );
}
