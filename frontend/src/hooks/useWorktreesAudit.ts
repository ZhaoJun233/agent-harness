import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createWorktreesAuditApi } from "../services/worktreesAuditApi";
import type { AuditCursor, AuditEvent, AuditFilter } from "../types/worktreesAudit";
import { useSecondaryRequest } from "./useSecondaryRequest";

type Api = ReturnType<typeof createWorktreesAuditApi>;
const limit = 50;

function descending(events: readonly AuditEvent[], before: AuditCursor | null) {
  let previous = before;
  for (const row of events) {
    if (
      previous &&
      (row.utc_ms > previous.utc_ms ||
        (row.utc_ms === previous.utc_ms && row.event_id >= previous.event_id))
    )
      return false;
    previous = row;
  }
  return true;
}

export function useAuditTimeline(api: Api) {
  const [filter, setFilter] = useState<AuditFilter>({});
  const [events, setEvents] = useState<readonly AuditEvent[]>([]);
  const [status, setStatus] = useState<"loading" | "ok" | "missing" | "busy" | "error">("loading");
  const [more, setMore] = useState(false);
  const loadSeqRef = useRef(0);
  const load = useCallback(
    async (cursor: AuditCursor | null) => {
      const seq = ++loadSeqRef.current;
      if (!cursor) {
        setEvents([]);
        setMore(false);
      }
      setStatus("loading");
      const page = await api.events(filter, cursor, limit);
      if (seq !== loadSeqRef.current) return;
      if (!descending(page.events, cursor)) return setStatus("error");
      setStatus(page.status);
      if (page.status === "busy" || page.status === "error") return;
      if (page.status === "missing") {
        setEvents([]);
        setMore(false);
        return;
      }
      setMore(page.events.length === limit);
      setEvents((previous) => (cursor ? [...previous, ...page.events] : page.events));
    },
    [api, filter],
  );
  useLayoutEffect(() => {
    void load(null);
    return () => {
      loadSeqRef.current++;
    };
  }, [load]);
  return {
    events,
    filter,
    status,
    more,
    change: (patch: AuditFilter) => setFilter((prev) => ({ ...prev, ...patch })),
    reload: () => load(null),
    next: () => load(events.at(-1) ?? null),
  };
}

export function useWorktreesAudit(baseUrl: string, workspaceId: string | null) {
  const api = useMemo(() => createWorktreesAuditApi(baseUrl), [baseUrl]);
  const [selected, setSelected] = useState<string | null>(null);
  const read = useMemo(
    () => (workspaceId ? () => api.worktrees(workspaceId) : null),
    [api, workspaceId],
  );
  const readDiff = useMemo(
    () => (workspaceId && selected ? () => api.diff(workspaceId, selected) : null),
    [api, selected, workspaceId],
  );
  const ledger = useSecondaryRequest(read);
  const diff = useSecondaryRequest(readDiff);
  return {
    api,
    ledger,
    diff,
    selected,
    select: (id: string) => setSelected((prev) => (prev === id ? null : id)),
    close: () => setSelected(null),
    refresh: () => {
      setSelected(null);
      void ledger.reload();
    },
  };
}
