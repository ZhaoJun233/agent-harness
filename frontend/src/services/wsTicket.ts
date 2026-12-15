import type { WsConnectionState } from "../types/protocol";
import { WsTicketResponseSchema } from "../types/workspaces";
import { readExpectedParentPid } from "./apiErrors";
import { requestJson } from "./apiTransport";

const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 5000;
const WS_POLICY_VIOLATION_CODE = 1008;
const WS_TICKET_TIMEOUT_MS = 5000;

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
  if (reason.includes("parent_pid")) options.onOwnershipConflict?.(reason);
  return true;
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
  void requestWsTicket(httpBase)
    .then((ticket) => {
      if (!isActive()) return;
      const ws = safeNewWebSocket(buildWsUrl(httpBase, wsPath, ticket), onRetry);
      if (ws !== null) onSocket(ws);
    })
    .catch(() => {
      if (isActive()) onRetry();
    });
}
