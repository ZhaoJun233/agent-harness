import { type TranscriptEvent, TranscriptEventSchema } from "../types/agentOs";
import type { WsConnectionState } from "../types/protocol";
import { isAuthBarrierActive } from "./apiErrors";
import { DEFAULT_API_BASE_URL } from "./apiTransport";
import {
  closeSocketSafely,
  handleManagedDisconnect,
  handlePolicyClose,
  nextBackoffMs,
  openAuthenticatedSocket,
  subscribeAuthRecovery,
} from "./wsTicket";

export interface TranscriptSocketOptions {
  readonly baseUrl?: string;
  readonly workspaceId: string;
  readonly goalId: string;
  readonly initialAfterSeq?: number;
  readonly onEvent: (event: TranscriptEvent) => void;
  readonly onStatusChange?: (status: WsConnectionState) => void;
  readonly onOwnershipConflict?: (reason: string) => void;
}

export interface TranscriptSocketHandle {
  readonly getLastSeq: () => number;
  readonly dispose: () => void;
}

/** 按 seq 严格去重并升序合并结构化 Transcript 事件；无变化时返回原引用。 */
export function mergeTranscriptEvents(
  existing: readonly TranscriptEvent[],
  incoming: readonly TranscriptEvent[],
): readonly TranscriptEvent[] {
  if (incoming.length === 0) return existing;
  const bySeq = new Map<number, TranscriptEvent>();
  for (const item of existing) {
    bySeq.set(item.seq, item);
  }
  let changed = false;
  for (const item of incoming) {
    if (!bySeq.has(item.seq)) {
      bySeq.set(item.seq, item);
      changed = true;
    }
  }
  if (!changed) return existing;
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

interface SeqCursor {
  contiguousSeq: number;
  readonly seen: Set<number>;
}

function advanceCursor(cursor: SeqCursor, seq: number): boolean {
  if (seq <= cursor.contiguousSeq || cursor.seen.has(seq)) return false;
  cursor.seen.add(seq);
  while (cursor.seen.has(cursor.contiguousSeq + 1)) {
    cursor.contiguousSeq += 1;
    cursor.seen.delete(cursor.contiguousSeq);
  }
  return true;
}

export function createTranscriptSocket(options: TranscriptSocketOptions): TranscriptSocketHandle {
  const httpBase = options.baseUrl ?? DEFAULT_API_BASE_URL;
  const wsPathBase = `/ws/transcript/${encodeURIComponent(options.workspaceId)}/${encodeURIComponent(options.goalId)}`;
  const cursor: SeqCursor = {
    contiguousSeq: Math.max(0, Math.floor(options.initialAfterSeq ?? 0)),
    seen: new Set<number>(),
  };

  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let disposed = false;
  let attempt = 0;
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

  const scheduleReconnect = (): void => {
    if (timer !== null) window.clearTimeout(timer);
    const delay = nextBackoffMs(attempt);
    attempt += 1;
    timer = window.setTimeout(connect, delay);
  };

  const handleMessage = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    try {
      const parsed = TranscriptEventSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      if (parsed.data.goal_id !== options.goalId) return;
      if (!advanceCursor(cursor, parsed.data.seq)) return;
      options.onEvent(parsed.data);
    } catch {
      // 忽略非法 JSON 帧
    }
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
      attempt = 0;
      options.onStatusChange?.("open");
    };
    ws.onmessage = (msg) => {
      if (!disposed && socket === ws) handleMessage(msg.data);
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
    const wsPath = `${wsPathBase}?after_seq=${cursor.contiguousSeq}`;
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
    getLastSeq: () => cursor.contiguousSeq,
    dispose,
  };
}
