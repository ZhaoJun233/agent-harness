import type { WorkspacesSnapshotResponse } from "../types/workspaces";

type Revision = Pick<WorkspacesSnapshotResponse, "revision" | "active_workspace_id">;

export function createFocusReceipts<T extends { workspaceId: string | null }>() {
  const pending = new Set<T>();
  const uncertain = new Set<T>();
  const startedAfter = new WeakMap<T, number>();
  const observations = new Map<number, T[]>();
  const claimed = new Set<number>();
  let lastBroadcast = -1;

  function settle() {
    const confirmed = new Set<T>();
    for (const [revision, candidates] of observations) {
      // A broadcast has no request ID. Other same-target HTTP replies can still claim its revision.
      if (candidates.some((ticket) => pending.has(ticket))) continue;
      const lost = candidates.find((ticket) => uncertain.has(ticket));
      if (lost) {
        confirmed.add(lost);
        uncertain.delete(lost);
      }
      observations.delete(revision);
    }
    if (!pending.size && !uncertain.size) claimed.clear();
    return confirmed;
  }

  function consumeRevision(revision: number) {
    if (revision <= lastBroadcast) return false;
    lastBroadcast = revision;
    const used = claimed.has(revision);
    for (const rev of claimed) if (rev <= revision) claimed.delete(rev);
    return !used;
  }

  return {
    pending,
    uncertain,
    begin(ticket: T, revision: number) {
      startedAfter.set(ticket, revision);
      pending.add(ticket);
    },
    broadcast({ revision, active_workspace_id }: Revision) {
      if (!consumeRevision(revision) || active_workspace_id === null) return;
      const candidates = [...pending, ...uncertain].filter((ticket) => {
        // An open under an unknown path can still claim this revision in its HTTP reply.
        const possibleTarget =
          ticket.workspaceId === null || ticket.workspaceId === active_workspace_id;
        return possibleTarget && (startedAfter.get(ticket) ?? -1) < revision;
      });
      if (!candidates.some((ticket) => ticket.workspaceId === active_workspace_id)) return;
      observations.set(revision, candidates);
      return settle();
    },
    finish(ticket: T, revision: number | null, networkLost: boolean) {
      pending.delete(ticket);
      if (revision !== null) {
        observations.delete(revision);
        if (revision > lastBroadcast) claimed.add(revision);
      } else if (networkLost && ticket.workspaceId) uncertain.add(ticket);
      return settle();
    },
    reset() {
      pending.clear();
      uncertain.clear();
      observations.clear();
      claimed.clear();
      lastBroadcast = -1;
    },
  };
}
