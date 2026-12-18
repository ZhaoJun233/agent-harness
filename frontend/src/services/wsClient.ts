import {
  type TerminalClientFrame,
  type WsConnectionState,
  type WsEvent,
  WsEventSchema,
} from "../types/protocol";
import { DEFAULT_API_BASE_URL } from "./apiClient";
import { isAuthBarrierActive } from "./apiErrors";
import {
  closeSocketSafely,
  handleManagedDisconnect,
  handlePolicyClose,
  nextBackoffMs,
  openAuthenticatedSocket,
  subscribeAuthRecovery,
} from "./wsTicket";

export type { WsConnectionState };

const MAX_TERMINAL_DIM = 1000;

export interface EventsSocketOptions {
  readonly baseUrl?: string;
  readonly onEvent: (event: WsEvent) => void;
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onReconnect?: () => void;
  readonly onOwnershipConflict?: (reason: string) => void;
}

export function createEventsSocket(options: EventsSocketOptions): { readonly dispose: () => void } {
  const httpBase = options.baseUrl ?? DEFAULT_API_BASE_URL;
  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let disposed = false;
  let attempt = 0;
  let hasOpenedOnce = false;
  let connectSeq = 0;
  let authBlocked = false;

  const scheduleReconnect = (): void => {
    if (timer !== null) window.clearTimeout(timer);
    const delay = nextBackoffMs(attempt);
    attempt += 1;
    timer = window.setTimeout(connect, delay);
  };

  const bindSocket = (ws: WebSocket): void => {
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
      if (isReconnect) options.onReconnect?.();
    };
    ws.onmessage = (msg) => {
      if (disposed || socket !== ws || typeof msg.data !== "string") return;
      try {
        const parsed = WsEventSchema.safeParse(JSON.parse(msg.data));
        if (parsed.success) options.onEvent(parsed.data);
      } catch {
        // 忽略非法 JSON 帧
      }
    };
    ws.onclose = (event) => {
      if (disposed || socket !== ws) return;
      socket = null;
      if (handlePolicyClose(event, options)) return;
      if (handleManagedDisconnect()) authBlocked = true;
      options.onStatusChange?.("reconnecting");
      scheduleReconnect();
    };
    ws.onerror = () => {
      if (!disposed && socket === ws && ws.readyState === WebSocket.OPEN) ws.close();
    };
  };

  const connect = (): void => {
    if (disposed) return;
    authBlocked = isAuthBarrierActive();
    const seq = ++connectSeq;
    options.onStatusChange?.(attempt === 0 ? "connecting" : "reconnecting");
    openAuthenticatedSocket(
      httpBase,
      "/ws/events",
      () => !disposed && seq === connectSeq,
      bindSocket,
      () => {
        options.onStatusChange?.("reconnecting");
        scheduleReconnect();
      },
    );
  };

  const unsubscribeAuth = subscribeAuthRecovery(() => {
    if (disposed || socket !== null || (!authBlocked && timer === null)) return;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    authBlocked = false;
    attempt = 0;
    connect();
  });

  connect();

  return {
    dispose: () => {
      disposed = true;
      unsubscribeAuth();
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
  const httpBase = options.baseUrl ?? DEFAULT_API_BASE_URL;
  const wsPath = `/ws/terminal/${encodeURIComponent(options.workspaceId)}/${encodeURIComponent(options.agentId)}`;
  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let disposed = false;
  let attempt = 0;
  let hasOpenedOnce = false;
  let connectSeq = 0;
  let authBlocked = false;
  let unsubscribeAuth = (): void => {};

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unsubscribeAuth();
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    closeSocketSafely(socket);
    socket = null;
    options.onStatusChange?.("closed");
  };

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

  const handleClose = (ws: WebSocket, event: CloseEvent): void => {
    if (disposed || socket !== ws) return;
    socket = null;
    if (event.code === 1000 && event.reason === "Workspace closed") {
      dispose();
      return;
    }
    if (handlePolicyClose(event, options)) return;
    if (handleManagedDisconnect()) authBlocked = true;
    options.onStatusChange?.("reconnecting");
    scheduleReconnect();
  };

  const bindSocket = (ws: WebSocket): void => {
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
    ws.onclose = (event) => handleClose(ws, event);
    ws.onerror = () => {
      if (!disposed && socket === ws && ws.readyState === WebSocket.OPEN) ws.close();
    };
  };

  const connect = (): void => {
    if (disposed) return;
    authBlocked = isAuthBarrierActive();
    const seq = ++connectSeq;
    options.onStatusChange?.(attempt === 0 ? "connecting" : "reconnecting");
    openAuthenticatedSocket(
      httpBase,
      wsPath,
      () => !disposed && seq === connectSeq,
      bindSocket,
      () => {
        options.onStatusChange?.("reconnecting");
        scheduleReconnect();
      },
    );
  };

  unsubscribeAuth = subscribeAuthRecovery(() => {
    if (disposed || socket !== null || (!authBlocked && timer === null)) return;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    authBlocked = false;
    attempt = 0;
    connect();
  });

  connect();

  return {
    sendInput: (data) => sendFrame({ type: "input", data }),
    sendResize: (cols, rows) => {
      if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
      const safeCols = Math.min(MAX_TERMINAL_DIM, Math.max(1, Math.floor(cols)));
      const safeRows = Math.min(MAX_TERMINAL_DIM, Math.max(1, Math.floor(rows)));
      sendFrame({ type: "resize", cols: safeCols, rows: safeRows });
    },
    dispose,
  };
}
