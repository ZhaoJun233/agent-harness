import {
  type TerminalClientFrame,
  type WsConnectionState,
  type WsEvent,
  WsEventSchema,
} from "../types/protocol";
import { DEFAULT_API_BASE_URL } from "./apiClient";

export type { WsConnectionState };

const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 5000;
const MAX_TERMINAL_DIM = 1000;

function toWsBaseUrl(httpBase: string): string {
  return httpBase.replace(/\/+$/, "").replace(/^http/i, "ws");
}

function nextBackoffMs(attempt: number): number {
  return Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(attempt, 4));
}

function closeSocketSafely(socket: WebSocket | null): void {
  if (socket === null) return;
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(1000, "client dispose");
  }
}

export interface EventsSocketOptions {
  readonly baseUrl?: string;
  readonly onEvent: (event: WsEvent) => void;
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onReconnect?: () => void;
}

export function createEventsSocket(options: EventsSocketOptions): { readonly dispose: () => void } {
  const wsUrl = `${toWsBaseUrl(options.baseUrl ?? DEFAULT_API_BASE_URL)}/ws/events`;
  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let disposed = false;
  let attempt = 0;
  let hasOpenedOnce = false;

  const connect = (): void => {
    if (disposed) return;
    options.onStatusChange?.(attempt === 0 ? "connecting" : "reconnecting");
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.onopen = () => {
      if (disposed) {
        closeSocketSafely(ws);
        return;
      }
      const isReconnect = hasOpenedOnce;
      hasOpenedOnce = true;
      attempt = 0;
      options.onStatusChange?.("open");
      if (isReconnect) {
        options.onReconnect?.();
      }
    };

    ws.onmessage = (msg) => {
      if (disposed || typeof msg.data !== "string") return;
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

    ws.onclose = () => {
      if (disposed) return;
      options.onStatusChange?.("reconnecting");
      const delay = nextBackoffMs(attempt);
      attempt += 1;
      timer = window.setTimeout(connect, delay);
    };

    ws.onerror = () => {
      if (!disposed && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    };
  };

  connect();

  return {
    dispose: () => {
      disposed = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      closeSocketSafely(socket);
      socket = null;
      options.onStatusChange?.("closed");
    },
  };
}

export interface TerminalSocketOptions {
  readonly baseUrl?: string;
  readonly agentId: string;
  readonly onData: (chunk: string) => void;
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onOpen?: () => void;
}

export interface TerminalSocketHandle {
  readonly sendInput: (data: string) => void;
  readonly sendResize: (cols: number, rows: number) => void;
  readonly dispose: () => void;
}

export function createTerminalSocket(options: TerminalSocketOptions): TerminalSocketHandle {
  const wsUrl = `${toWsBaseUrl(options.baseUrl ?? DEFAULT_API_BASE_URL)}/ws/terminal/${encodeURIComponent(options.agentId)}`;
  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let disposed = false;
  let attempt = 0;

  const sendFrame = (frame: TerminalClientFrame): void => {
    if (!disposed && socket !== null && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
  };

  const connect = (): void => {
    if (disposed) return;
    options.onStatusChange?.(attempt === 0 ? "connecting" : "reconnecting");
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.onopen = () => {
      if (disposed) {
        closeSocketSafely(ws);
        return;
      }
      attempt = 0;
      options.onStatusChange?.("open");
      options.onOpen?.();
    };

    ws.onmessage = (msg) => {
      if (!disposed && typeof msg.data === "string") {
        options.onData(msg.data);
      }
    };

    ws.onclose = () => {
      if (disposed) return;
      options.onStatusChange?.("reconnecting");
      const delay = nextBackoffMs(attempt);
      attempt += 1;
      timer = window.setTimeout(connect, delay);
    };

    ws.onerror = () => {
      if (!disposed && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    };
  };

  connect();

  return {
    sendInput: (data) => {
      sendFrame({ type: "input", data });
    },
    sendResize: (cols, rows) => {
      const safeCols = Math.min(MAX_TERMINAL_DIM, Math.max(1, Math.floor(cols)));
      const safeRows = Math.min(MAX_TERMINAL_DIM, Math.max(1, Math.floor(rows)));
      sendFrame({ type: "resize", cols: safeCols, rows: safeRows });
    },
    dispose: () => {
      disposed = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      closeSocketSafely(socket);
      socket = null;
      options.onStatusChange?.("closed");
    },
  };
}
