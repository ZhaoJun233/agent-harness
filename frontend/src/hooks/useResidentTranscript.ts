import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { createAgentOsApi } from "../services/agentOsApi";
import { createTranscriptSocket, mergeTranscriptEvents } from "../services/transcriptWs";
import type { TranscriptEvent } from "../types/agentOs";
import type { WsConnectionState } from "../types/protocol";

type Api = ReturnType<typeof createAgentOsApi>;
interface Snapshot {
  readonly transcript: readonly TranscriptEvent[];
  readonly transcriptStatus: WsConnectionState;
}
const empty: Snapshot = { transcript: [], transcriptStatus: "closed" };

function subscribeGoal(api: Api, workspaceId: string, goalId: string, notify: () => void) {
  let active = true;
  let snapshot = empty;
  let socket: ReturnType<typeof createTranscriptSocket> | undefined;
  const publish = (patch: Partial<Snapshot>) => {
    if (!active) return;
    snapshot = { ...snapshot, ...patch };
    notify();
  };
  void api
    .listTranscriptAfter(workspaceId, goalId, 0, 500)
    .catch(() => [])
    .then((initial) => {
      if (!active) return;
      const transcript = mergeTranscriptEvents([], initial);
      publish({ transcript });
      socket = createTranscriptSocket({
        baseUrl: api.baseUrl,
        workspaceId,
        goalId,
        initialAfterSeq: transcript.at(-1)?.seq ?? 0,
        onEvent: (event) =>
          publish({ transcript: mergeTranscriptEvents(snapshot.transcript, [event]) }),
        onStatusChange: (transcriptStatus) => publish({ transcriptStatus }),
      });
    });
  return {
    goalId,
    read: () => snapshot,
    dispose() {
      active = false;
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
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read(id: string | null, goal: string | null) {
      const entry = id ? entries.get(id) : undefined;
      return entry?.goalId === goal ? entry.read() : empty;
    },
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
  return useSyncExternalStore(pool.subscribe, () => pool.read(workspaceId, goalId));
}
