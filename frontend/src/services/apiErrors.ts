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

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.finally(() => signal.removeEventListener("abort", onAbort)).then(resolve, reject);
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
    if (signal?.aborted) throw new ApiError(0, "NETWORK_ERROR", "读取后端响应超时或已取消");
    throw new ApiError(response.status, nonJsonCode, nonJsonMsg);
  }
}

async function readApiErrorBody(
  response: Response,
  signal: AbortSignal | null = null,
): Promise<ApiError | null> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await awaitWithSignal(response.json(), signal));
    if (parsed.success) return new ApiError(response.status, parsed.data.code, parsed.data.message);
  } catch (err) {
    if (signal?.aborted) throw err;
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
  const isServer = response.status >= 500;
  const code = isServer ? "INTERNAL_ERROR" : "PORT_CONFLICT";
  const msg = isServer
    ? `本地后端返回临时错误（HTTP ${response.status}）`
    : `端口已被其他服务占用（HTTP ${response.status}）`;
  return new ApiError(response.status, code, msg);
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

export function hasLockbayFingerprint(raw: unknown): boolean {
  return (
    typeof raw === "object" && raw !== null && (raw as { readonly app?: unknown }).app === "lockbay"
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

interface LockbayAuthGlobal {
  readonly token?: string;
  readonly managedByShell?: boolean;
}
interface TauriBootGlobals {
  __LOCKBAY_EXPECTED_PARENT_PID__?: number;
  readonly __LOCKBAY_DAEMON_ERROR__?: string;
  readonly __LOCKBAY_DAEMON_TERMINATED__?: boolean;
  __LOCKBAY_AUTH__?: LockbayAuthGlobal;
}

// 仅驻留进程内存的运行时令牌容器，严禁写入 localStorage 或 sessionStorage。
const runtimeAuthState: { token: string | null } = { token: null };
const bootGlobals = (): TauriBootGlobals => globalThis as unknown as TauriBootGlobals;

/** 开发态一次性消费 URL hash 引导令牌并立即清理地址栏，避免历史记录泄露。 */
export function consumeDevBootstrapToken(): string | null {
  if (typeof window === "undefined" || !window.location?.hash) return null;
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const token = params.get("lockbay_token")?.trim() ?? "";
  if (!token) return null;
  runtimeAuthState.token = token;
  params.delete("lockbay_token");
  const nextHash = params.toString();
  const nextUrl = `${window.location.pathname}${window.location.search}${nextHash ? `#${nextHash}` : ""}`;
  try {
    window.history.replaceState(null, "", nextUrl);
  } catch {}
  return token;
}

export function setRuntimeAuthToken(token: string | null): void {
  const cleaned = token?.trim() ?? "";
  runtimeAuthState.token = cleaned.length > 0 ? cleaned : null;
}

export function isManagedByShell(): boolean {
  return bootGlobals().__LOCKBAY_AUTH__?.managedByShell === true;
}

/** 终止、归属冲突或失联时同步清除前端缓存的旧令牌与父 PID 归属。 */
export function clearRuntimeAuthCredentials(): void {
  runtimeAuthState.token = null;
  const g = bootGlobals();
  try {
    Reflect.deleteProperty(g, "__LOCKBAY_EXPECTED_PARENT_PID__");
  } catch {}
  try {
    if (g.__LOCKBAY_AUTH__?.managedByShell === true) {
      g.__LOCKBAY_AUTH__ = Object.freeze({ managedByShell: true });
    } else {
      Reflect.deleteProperty(g, "__LOCKBAY_AUTH__");
    }
  } catch {}
}

export function readRuntimeAuthToken(): string | null {
  const g = bootGlobals();
  if (g.__LOCKBAY_DAEMON_TERMINATED__ === true) {
    runtimeAuthState.token = null;
    return null;
  }
  const injected =
    typeof g.__LOCKBAY_AUTH__?.token === "string" ? g.__LOCKBAY_AUTH__.token.trim() : "";
  if (g.__LOCKBAY_AUTH__?.managedByShell === true) {
    if (injected.length > 0) return injected;
    runtimeAuthState.token = null;
    return null;
  }
  return (
    runtimeAuthState.token ?? consumeDevBootstrapToken() ?? (injected.length > 0 ? injected : null)
  );
}

export interface InitialDaemonState {
  readonly message: string;
  readonly terminated: boolean;
}

export function readExpectedParentPid(): number | null {
  const g = bootGlobals();
  if (g.__LOCKBAY_DAEMON_TERMINATED__ === true) return null;
  if (g.__LOCKBAY_AUTH__?.managedByShell === true && readRuntimeAuthToken() === null) return null;
  const pid = g.__LOCKBAY_EXPECTED_PARENT_PID__;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function readInitialDaemonState(): InitialDaemonState | null {
  const g = bootGlobals();
  const msg = typeof g.__LOCKBAY_DAEMON_ERROR__ === "string" ? g.__LOCKBAY_DAEMON_ERROR__ : "";
  return msg.length > 0
    ? { message: msg, terminated: g.__LOCKBAY_DAEMON_TERMINATED__ !== false }
    : null;
}

/** 桌面壳托管拉起 lockbayd 期间，等待新轮换的控制面令牌注入内存后再发起业务请求。 */
export function isAwaitingShellAuthToken(): boolean {
  return isManagedByShell() && readRuntimeAuthToken() === null;
}

/** 托管态未取得有效令牌或守护进程已终止时，阻断业务与 ws-ticket 请求继续携带旧凭据。 */
export function isAuthBarrierActive(): boolean {
  return bootGlobals().__LOCKBAY_DAEMON_TERMINATED__ === true || isAwaitingShellAuthToken();
}

export function isInstanceMismatchError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status === 409 &&
    readExpectedParentPid() !== null &&
    err.message.includes("different desktop window")
  );
}
