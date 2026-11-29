import {
  type TerminalClientFrame,
  type WsConnectionState,
  type WsEvent,
  WsEventSchema,
} from "../types/protocol";
import { DEFAULT_API_BASE_URL } from "./apiClient";
import { readExpectedParentPid } from "./apiErrors";

export type { WsConnectionState };

const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 5000;
const MAX_TERMINAL_DIM = 1000;
const WS_POLICY_VIOLATION_CODE = 1008;

function toWsBaseUrl(httpBase: string): string {
  return httpBase.replace(/\/+$/, "").replace(/^http/i, "ws");
}

function appendOwnershipQuery(url: string): string {
  const pid = readExpectedParentPid();
  return pid === null ? url : `${url}?parent_pid=${pid}`;
}

function nextBackoffMs(attempt: number): number {
  return Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(attempt, 4));
}

function closeSocketSafely(socket: WebSocket | null): void {
  if (socket === null) return;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  if (socket.readyState === WebSocket.OPEN) {
    socket.onopen = null;
    socket.close(1000, "client dispose");
  }
}

type SocketStatusCallbacks = {
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onOwnershipConflict?: (reason: string) => void;
};

function handlePolicyClose(event: CloseEvent, options: SocketStatusCallbacks): boolean {
  if (event.code !== WS_POLICY_VIOLATION_CODE) return false;
  options.onStatusChange?.("closed");
  const reason = typeof event.reason === "string" ? event.reason : "";
  if (reason.includes("parent_pid")) options.onOwnershipConflict?.(reason);
  return true;
}

function safeNewWebSocket(
  wsUrl: string,
  onStatusChange: ((status: WsConnectionState) => void) | undefined,
  scheduleReconnect: () => void,
): WebSocket | null {
  try {
    return new WebSocket(wsUrl);
  } catch {
    onStatusChange?.("reconnecting");
    scheduleReconnect();
    return null;
  }
}

export interface EventsSocketOptions {
  readonly baseUrl?: string;
  readonly onEvent: (event: WsEvent) => void;
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onReconnect?: () => void;
  readonly onOwnershipConflict?: (reason: string) => void;
}

export function createEventsSocket(options: EventsSocketOptions): { readonly dispose: () => void } {
  const wsUrl = appendOwnershipQuery(
    `${toWsBaseUrl(options.baseUrl ?? DEFAULT_API_BASE_URL)}/ws/events`,
  );
  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let disposed = false;
  let attempt = 0;
  let hasOpenedOnce = false;

  const scheduleReconnect = (): void => {
    if (timer !== null) window.clearTimeout(timer);
    const delay = nextBackoffMs(attempt);
    attempt += 1;
    timer = window.setTimeout(connect, delay);
  };

  const connect = (): void => {
    if (disposed) return;
    options.onStatusChange?.(attempt === 0 ? "connecting" : "reconnecting");
    const ws = safeNewWebSocket(wsUrl, options.onStatusChange, scheduleReconnect);
    if (ws === null) return;
    socket = ws;

    ws.onopen = () => {
      if (disposed || socket !== ws) {
        ws.close(1000, "client dispose");
        return;
      }
      const isReconnect = hasOpenedOnce || attempt > 0;
      hasOpenedOnce = true;
      attempt = 0;
      options.onStatusChange?.("open");
      if (isReconnect) {
        options.onReconnect?.();
      }
    };

    ws.onmessage = (msg) => {
      if (disposed || socket !== ws || typeof msg.data !== "string") return;
      try {
        const raw: unknown = JSON.parse(msg.data);
        const parsed = WsEventSchema.safeParse(raw);
        if (parsed.success) {
          options.onEvent(parsed.data);
        }
      } catch {
        // 忽略非法 JSON 帧
      }
    };

    ws.onclose = (event) => {
      if (disposed || socket !== ws) return;
      if (handlePolicyClose(event, options)) return;
      options.onStatusChange?.("reconnecting");
      scheduleReconnect();
    };

    ws.onerror = () => {
      if (!disposed && socket === ws && ws.readyState === WebSocket.OPEN) ws.close();
    };
  };

  connect();

  return {
    dispose: () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      closeSocketSafely(socket);
      socket = null;
      options.onStatusChange?.("closed");
    },
  };
}

export interface TerminalSocketOptions {
  readonly baseUrl?: string;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly onData: (chunk: string) => void;
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onOpen?: (isReconnect: boolean) => void;
  readonly onOwnershipConflict?: (reason: string) => void;
}

export interface TerminalSocketHandle {
  readonly sendInput: (data: string) => void;
  readonly sendResize: (cols: number, rows: number) => void;
  readonly dispose: () => void;
}

export function createTerminalSocket(options: TerminalSocketOptions): TerminalSocketHandle {
  const wsBase = toWsBaseUrl(options.baseUrl ?? DEFAULT_API_BASE_URL);
  const wsPath = `/ws/terminal/${encodeURIComponent(options.workspaceId)}/${encodeURIComponent(options.agentId)}`;
  const wsUrl = appendOwnershipQuery(`${wsBase}${wsPath}`);
  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let disposed = false;
  let attempt = 0;
  let hasOpenedOnce = false;

  const sendFrame = (frame: TerminalClientFrame): void => {
    if (!disposed && socket !== null && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
  };

  const scheduleReconnect = (): void => {
    if (timer !== null) window.clearTimeout(timer);
    const delay = nextBackoffMs(attempt);
    attempt += 1;
    timer = window.setTimeout(connect, delay);
  };

  const connect = (): void => {
    if (disposed) return;
    options.onStatusChange?.(attempt === 0 ? "connecting" : "reconnecting");
    const ws = safeNewWebSocket(wsUrl, options.onStatusChange, scheduleReconnect);
    if (ws === null) return;
    socket = ws;

    ws.onopen = () => {
      if (disposed || socket !== ws) {
        ws.close(1000, "client dispose");
        return;
      }
      const isReconnect = hasOpenedOnce || attempt > 0;
      hasOpenedOnce = true;
      attempt = 0;
      options.onStatusChange?.("open");
      options.onOpen?.(isReconnect);
    };

    ws.onmessage = (msg) => {
      if (!disposed && socket === ws && typeof msg.data === "string") options.onData(msg.data);
    };

    ws.onclose = (event) => {
      if (disposed || socket !== ws) return;
      if (handlePolicyClose(event, options)) return;
      options.onStatusChange?.("reconnecting");
      scheduleReconnect();
    };

    ws.onerror = () => {
      if (!disposed && socket === ws && ws.readyState === WebSocket.OPEN) ws.close();
    };
  };

  connect();

  return {
    sendInput: (data) => sendFrame({ type: "input", data }),
    sendResize: (cols, rows) => {
      if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
      const safeCols = Math.min(MAX_TERMINAL_DIM, Math.max(1, Math.floor(cols)));
      const safeRows = Math.min(MAX_TERMINAL_DIM, Math.max(1, Math.floor(rows)));
      sendFrame({ type: "resize", cols: safeCols, rows: safeRows });
    },
    dispose: () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      closeSocketSafely(socket);
      socket = null;
      options.onStatusChange?.("closed");
    },
  };
}
