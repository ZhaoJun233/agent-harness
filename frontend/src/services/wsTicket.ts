import type { WsConnectionState } from "../types/protocol";
import { WsTicketResponseSchema } from "../types/workspaces";
import {
  ApiError,
  clearRuntimeAuthCredentials,
  isAuthBarrierActive,
  isInstanceMismatchError,
  isManagedByShell,
  readExpectedParentPid,
} from "./apiErrors";
import { requestJson } from "./apiTransport";

const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 5000;
const WS_POLICY_VIOLATION_CODE = 1008;
const WS_TICKET_TIMEOUT_MS = 5000;
const REVERIFY_EVENT = "lockbay://request-reverify";
const AUTH_READY_EVENTS = ["lockbay-auth-ready", "lockbay:auth-updated"] as const;

export type SocketStatusCallbacks = {
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onOwnershipConflict?: (reason: string) => void;
};

function toWsBaseUrl(httpBase: string): string {
  return httpBase.replace(/\/+$/, "").replace(/^http/i, "ws");
}

export function nextBackoffMs(attempt: number): number {
  return Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(attempt, 4));
}

export function closeSocketSafely(socket: WebSocket | null): void {
  if (socket === null) return;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  if (socket.readyState === WebSocket.OPEN) {
    socket.onopen = null;
    socket.close(1000, "client dispose");
  }
}

export function handlePolicyClose(event: CloseEvent, options: SocketStatusCallbacks): boolean {
  if (event.code !== WS_POLICY_VIOLATION_CODE) return false;
  options.onStatusChange?.("closed");
  const reason = typeof event.reason === "string" ? event.reason : "";
  if (reason.includes("parent_pid")) {
    clearRuntimeAuthCredentials();
    options.onOwnershipConflict?.(reason);
  } else if (isManagedByShell()) {
    clearRuntimeAuthCredentials();
  }
  return true;
}

/** 通知 Tauri 桌面壳重新校验后端归属并轮换控制面令牌；非 Tauri 环境静默忽略。 */
function requestShellReverify(): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void import("@tauri-apps/api/event").then(({ emit }) => emit(REVERIFY_EVENT)).catch(() => {});
}

/** 受管模式 WS 非主动断线时同步清空旧凭据并通知壳重新归属校验。 */
export function handleManagedDisconnect(): boolean {
  if (!isManagedByShell()) return false;
  clearRuntimeAuthCredentials();
  requestShellReverify();
  return true;
}

/** 监听桌面壳新令牌注入事件，待认证屏障解除后立即触发重连恢复。 */
export function subscribeAuthRecovery(onReady: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const handler = (): void => {
    if (!isAuthBarrierActive()) onReady();
  };
  for (const name of AUTH_READY_EVENTS) {
    window.addEventListener(name, handler);
  }
  return () => {
    for (const name of AUTH_READY_EVENTS) {
      window.removeEventListener(name, handler);
    }
  };
}

/**
 * 拼装 WebSocket 连接地址：仅附加 parent_pid 与短时单次票据，绝不将长效 Bearer Token 放入 URL。
 */
function buildWsUrl(httpBase: string, wsPath: string, ticket: string): string {
  const qIndex = wsPath.indexOf("?");
  const pathname = qIndex >= 0 ? wsPath.slice(0, qIndex) : wsPath;
  const rawQuery = qIndex >= 0 ? wsPath.slice(qIndex + 1) : "";
  const base = `${toWsBaseUrl(httpBase)}${pathname}`;
  const params = new URLSearchParams(rawQuery);
  const pid = readExpectedParentPid();
  if (pid !== null) params.set("parent_pid", String(pid));
  params.set("ticket", ticket);
  return `${base}?${params}`;
}

async function requestWsTicket(httpBase: string): Promise<string> {
  if (isAuthBarrierActive()) {
    throw new ApiError(401, "UNAUTHORIZED", "等待桌面壳完成归属校验并注入控制面令牌");
  }
  const cleanBase = httpBase.replace(/\/+$/, "");
  const res = await requestJson(
    cleanBase,
    "/api/auth/ws-ticket",
    { method: "POST" },
    WsTicketResponseSchema,
    WS_TICKET_TIMEOUT_MS,
  );
  return res.ticket;
}

function safeNewWebSocket(wsUrl: string, onRetry: () => void): WebSocket | null {
  try {
    return new WebSocket(wsUrl);
  } catch {
    onRetry();
    return null;
  }
}

export function openAuthenticatedSocket(
  httpBase: string,
  wsPath: string,
  isActive: () => boolean,
  onSocket: (ws: WebSocket) => void,
  onRetry: () => void,
): void {
  if (isAuthBarrierActive()) {
    void Promise.resolve().then(() => {
      if (isActive()) onRetry();
    });
    return;
  }
  void requestWsTicket(httpBase)
    .then((ticket) => {
      if (!isActive()) return;
      if (isAuthBarrierActive()) {
        onRetry();
        return;
      }
      const ws = safeNewWebSocket(buildWsUrl(httpBase, wsPath, ticket), onRetry);
      if (ws !== null) onSocket(ws);
    })
    .catch((err: unknown) => {
      if (
        isInstanceMismatchError(err) ||
        (err instanceof ApiError && err.status === 401 && isManagedByShell())
      ) {
        clearRuntimeAuthCredentials();
        if (isManagedByShell()) requestShellReverify();
      }
      if (isActive()) onRetry();
    });
}
