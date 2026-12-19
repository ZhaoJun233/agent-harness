import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { createAgentOsApi } from "../services/agentOsApi";
import { createTranscriptSocket, mergeTranscriptEvents } from "../services/transcriptWs";
import type { TranscriptEvent } from "../types/agentOs";
import {
  applyLiveTranscriptEvent,
  applyTranscriptWindow,
  computeRetryDelay,
  EMPTY_TRANSCRIPT_SNAPSHOT,
  HistoryLiveBuffer,
  mergeOlderTranscriptPage,
  TRANSCRIPT_PAGE_LIMIT,
  TRANSCRIPT_TAIL_LIMIT,
  type TranscriptSnapshot,
} from "./transcriptWindow";

type Api = ReturnType<typeof createAgentOsApi>;

function subscribeGoal(api: Api, workspaceId: string, goalId: string, notify: () => void) {
  let active = true;
  let snapshot = EMPTY_TRANSCRIPT_SNAPSHOT;
  let socket: ReturnType<typeof createTranscriptSocket> | undefined;
  let retryTimer: number | null = null;
  let initialAttempt = 0;
  let reachedStart = false;
  let epoch = 0;
  let live: HistoryLiveBuffer | null = null;

  const publish = (patch: Partial<TranscriptSnapshot>) => {
    if (!active) return;
    snapshot = { ...snapshot, ...patch };
    if (!snapshot.loadingHistory && !snapshot.hasNewerGap) live = null;
    notify();
  };

  const clearRetry = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const startLiveStream = (initialNewest: number) => {
    socket?.dispose();
    socket = createTranscriptSocket({
      baseUrl: api.baseUrl,
      workspaceId,
      goalId,
      initialAfterSeq: initialNewest,
      onEvent: (event) => {
        const { patch, resetReachedStart } = applyLiveTranscriptEvent(
          snapshot,
          event,
          reachedStart,
          live,
        );
        if (resetReachedStart) reachedStart = false;
        publish(patch);
      },
      onStatusChange: (transcriptStatus) => publish({ transcriptStatus }),
    });
  };

  const loadTail = (isJump: boolean) => {
    if (!active) return;
    clearRetry();
    const reqEpoch = ++epoch;
    if (!snapshot.hasNewerGap) live = null;
    publish({ loadingHistory: true, historyError: null });
    void api
      .listTranscriptTail(workspaceId, goalId, TRANSCRIPT_TAIL_LIMIT)
      .then((rows) => {
        if (!active || reqEpoch !== epoch) return;
        initialAttempt = 0;
        reachedStart = false;
        const initial = applyTranscriptWindow(mergeTranscriptEvents([], rows), "tail");
        const oldestSeq = initial[0]?.seq ?? null;
        const newestSeq = initial.at(-1)?.seq ?? null;
        publish({
          transcript: initial,
          oldestSeq,
          newestSeq,
          hasMoreHistory: oldestSeq !== null && oldestSeq > 1,
          hasNewerGap: false,
          missedLiveCount: 0,
          loadingHistory: false,
          historyError: null,
          jumpToLatestCount: isJump ? snapshot.jumpToLatestCount + 1 : snapshot.jumpToLatestCount,
        });
        startLiveStream(newestSeq ?? 0);
      })
      .catch(() => {
        if (!active || reqEpoch !== epoch) return;
        if (isJump) {
          publish({ loadingHistory: false, historyError: "返回最新记录失败，请重试" });
          return;
        }
        const delay = computeRetryDelay(initialAttempt);
        initialAttempt += 1;
        publish({ loadingHistory: false, historyError: "加载会话记录失败，正在自动重试…" });
        retryTimer = window.setTimeout(() => loadTail(false), delay);
      });
  };

  const canLoadOlder = (): number | null => {
    const cursor = snapshot.oldestSeq;
    if (!active || snapshot.loadingHistory || !snapshot.hasMoreHistory) return null;
    return cursor && cursor > 1 ? cursor : null;
  };

  const commitOlderRows = (
    older: readonly TranscriptEvent[],
    baseTranscript: readonly TranscriptEvent[],
    cursor: number,
    buffer: HistoryLiveBuffer,
  ): void => {
    if (older.length === 0) {
      reachedStart = true;
      publish({ loadingHistory: false, hasMoreHistory: false });
      return;
    }
    publish(
      mergeOlderTranscriptPage({
        snapshot,
        older,
        baseTranscript,
        cursor,
        live: buffer,
      }),
    );
  };

  const loadOlderHistory = async (): Promise<void> => {
    const cursor = canLoadOlder();
    if (cursor === null) return;
    const reqEpoch = epoch;
    const isCurrent = () => active && reqEpoch === epoch;
    const baseTranscript = snapshot.transcript;
    const buffer = live ?? new HistoryLiveBuffer(baseTranscript.at(-1)?.seq ?? 0);
    live = buffer;
    publish({ loadingHistory: true, historyError: null });
    let older: readonly TranscriptEvent[];
    try {
      older = await api.listTranscriptBefore(workspaceId, goalId, cursor, TRANSCRIPT_PAGE_LIMIT);
    } catch {
      if (isCurrent()) {
        publish({ loadingHistory: false, historyError: "加载更早历史失败，请重试" });
      }
      return;
    }
    if (isCurrent()) commitOlderRows(older, baseTranscript, cursor, buffer);
  };

  const jumpToLatest = (): void => loadTail(true);
  const retryInitialLoad = (): void => {
    initialAttempt = 0;
    loadTail(false);
  };

  loadTail(false);

  return {
    goalId,
    read: () => snapshot,
    loadOlderHistory,
    jumpToLatest,
    retryInitialLoad,
    dispose() {
      active = false;
      clearRetry();
      socket?.dispose();
    },
  };
}

function createPool(api: Api) {
  const entries = new Map<string, ReturnType<typeof subscribeGoal>>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const release = (id: string) => {
    entries.get(id)?.dispose();
    entries.delete(id);
  };
  const getMatch = (id: string | null, goal: string | null) => {
    const entry = id ? entries.get(id) : undefined;
    return entry?.goalId === goal ? entry : undefined;
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read: (id: string | null, goal: string | null) =>
      getMatch(id, goal)?.read() ?? EMPTY_TRANSCRIPT_SNAPSHOT,
    loadOlder: (id: string | null, goal: string | null): Promise<void> =>
      getMatch(id, goal)?.loadOlderHistory() ?? Promise.resolve(),
    jumpToLatest: (id: string | null, goal: string | null): void =>
      getMatch(id, goal)?.jumpToLatest(),
    retryInitial: (id: string | null, goal: string | null): void =>
      getMatch(id, goal)?.retryInitialLoad(),
    retain(ids: readonly string[]) {
      for (const id of entries.keys()) if (!ids.includes(id)) release(id);
    },
    select(id: string, goal: string | null) {
      if (entries.get(id)?.goalId === goal) return;
      release(id);
      if (goal) entries.set(id, subscribeGoal(api, id, goal, notify));
    },
  };
}

export function useResidentTranscript(
  api: Api,
  ids: readonly string[],
  workspaceId: string | null,
  goalId: string | null,
) {
  const pool = useMemo(() => createPool(api), [api]);
  useEffect(() => () => pool.retain([]), [pool]);
  useEffect(() => {
    pool.retain(ids);
    if (workspaceId) pool.select(workspaceId, goalId);
  }, [pool, ids, workspaceId, goalId]);
  const snapshot = useSyncExternalStore(pool.subscribe, () => pool.read(workspaceId, goalId));
  const loadOlderHistory = useCallback(
    () => pool.loadOlder(workspaceId, goalId),
    [pool, workspaceId, goalId],
  );
  const jumpToLatest = useCallback(
    () => pool.jumpToLatest(workspaceId, goalId),
    [pool, workspaceId, goalId],
  );
  const retryInitialLoad = useCallback(
    () => pool.retryInitial(workspaceId, goalId),
    [pool, workspaceId, goalId],
  );
  return { ...snapshot, loadOlderHistory, jumpToLatest, retryInitialLoad };
}
