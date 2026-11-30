import { ApiError } from "../services/apiErrors";
import type { WorkspacesSnapshotResponse as Snapshot } from "../types/workspaces";
import { createFocusReceipts } from "./workspaceFocusReceipts";

interface FocusRequest {
  workspaceId: string | null;
  readonly repoRoot?: string;
  accepted?: boolean;
  onAccepted?: () => void;
  readonly onRejected?: () => void;
}

export type FocusUpdate = Snapshot | { readonly showWorkspaceId: string | null };

export function createWorkspaceFocusOrder() {
  const receipts = createFocusReceipts<FocusRequest>();
  const { pending, uncertain } = receipts;
  let desired: FocusRequest | null = null;
  let server: Snapshot | null = null;
  let shown: string | null = null;
  let correcting: FocusRequest | null = null;
  let displaced = false;
  let correct: ((id: string) => void) | undefined;

  function reconcile() {
    if (pending.size || !desired?.workspaceId || !server) return;
    if (displaced && desired.workspaceId !== server.active_workspace_id) {
      if (!awaiting(desired.workspaceId)) correct?.(desired.workspaceId);
    } else if (!uncertain.size) {
      desired = null;
    }
  }

  function select(request: FocusRequest) {
    desired = request;
    displaced = false;
    correcting = null;
  }

  function awaiting(id: string | null) {
    return Array.from(uncertain).some((ticket) => ticket.workspaceId === id);
  }

  function observeBroadcast(snapshot: Pick<Snapshot, "revision" | "active_workspace_id">) {
    const confirmed = receipts.broadcast(snapshot);
    completeArrival(confirmed);
    if (confirmed?.size) reconcile();
  }

  function completeArrival(confirmed?: ReadonlySet<FocusRequest>, succeeded?: FocusRequest | null) {
    if (!desired) return;
    if (desired === succeeded || confirmed?.has(desired)) desired.accepted = true;
    if (!desired.accepted || desired.workspaceId !== shown) return;
    const arrival = desired.onAccepted;
    desired.onAccepted = undefined;
    arrival?.();
  }

  function fromEarlierRequest(id: string | null) {
    const obsolete = Array.from(pending).some((r) => r !== desired && r.workspaceId === id);
    return obsolete || awaiting(id) || (displaced && server?.active_workspace_id === id);
  }

  function followServer(id: string | null) {
    shown = id;
    if (server?.active_workspace_id === id) return;
    uncertain.clear();
    if (desired && !pending.has(desired)) desired = null;
  }

  function projectFocus(snapshot: Snapshot) {
    const id = snapshot.active_workspace_id;
    if (!desired || desired.workspaceId === id) {
      shown = id;
      displaced = false;
      return;
    }
    displaced = fromEarlierRequest(id);
    if (displaced) {
      shown = snapshot.workspaces.find((ws) => ws.workspace_id === shown)?.workspace_id ?? id;
    } else followServer(id);
  }

  function project(snapshot: Snapshot): Snapshot {
    const id = snapshot.active_workspace_id;
    projectFocus(snapshot);
    server = snapshot;
    return shown === id ? snapshot : { ...snapshot, active_workspace_id: shown };
  }

  function reject(ticket: FocusRequest, correction: boolean, networkLost: boolean) {
    if (networkLost && ticket.workspaceId !== null) return null;
    if (!correction && ticket !== desired) return null;
    desired?.onRejected?.();
    desired = null;
    displaced = false;
    uncertain.clear();
    if (!server) return null;
    shown = server.active_workspace_id;
    return { showWorkspaceId: shown };
  }

  return {
    project,
    observeBroadcast,
    begin(ticket: FocusRequest, correction: boolean, reconcileFocus: (id: string) => void) {
      correct = reconcileFocus;
      if (ticket.repoRoot)
        ticket.workspaceId =
          server?.workspaces.find((ws) => ws.repo_root === ticket.repoRoot)?.workspace_id ?? null;
      if (correction) correcting = ticket;
      else select(ticket);
      receipts.begin(ticket, server?.revision ?? -1);
      return ticket;
    },
    retain(id: string | null) {
      if (!id || (correcting && desired?.workspaceId === id)) return;
      select({ workspaceId: id });
      shown = id;
      displaced = server !== null && id !== server.active_workspace_id;
      reconcile();
    },
    finish(ticket: FocusRequest, revision: number | null, networkLost: boolean) {
      if (!pending.has(ticket)) return null;
      const correction = ticket === correcting;
      if (correction) correcting = null;
      const confirmed = receipts.finish(ticket, revision, networkLost);
      const fallback = revision === null ? reject(ticket, correction, networkLost) : null;
      const intent = correction ? desired : ticket;
      completeArrival(confirmed, revision !== null ? intent : null);
      reconcile();
      return fallback;
    },
    confirmOpenIdentity(ticket: FocusRequest, snapshot: Snapshot) {
      ticket.workspaceId = snapshot.active_workspace_id;
      // An open reply can establish identity after its workspace data is already out of date.
      if (
        desired === ticket &&
        server &&
        server.active_workspace_id === ticket.workspaceId &&
        server.revision >= snapshot.revision
      ) {
        shown = ticket.workspaceId;
        displaced = false;
        return { showWorkspaceId: shown };
      }
      return null;
    },
    reset() {
      receipts.reset();
      desired = null;
      correcting = null;
      correct = undefined;
      displaced = false;
      server = null;
      shown = null;
    },
  };
}

export type WorkspaceFocusOrder = ReturnType<typeof createWorkspaceFocusOrder>;
export type FocusProjection = Pick<WorkspaceFocusOrder, "project" | "reset" | "observeBroadcast">;
type RunFocus = (key: string, operation: () => Promise<Snapshot>) => Promise<Snapshot | null>;

export function createOrderedFocus(
  order: WorkspaceFocusOrder,
  api: {
    focusWorkspace(id: string): Promise<Snapshot>;
    openWorkspace(root: string): Promise<Snapshot>;
  },
  apply: (update: FocusUpdate) => Promise<void>,
  run: RunFocus,
) {
  function applyReply(ticket: FocusRequest, snapshot: Snapshot) {
    const reveal = ticket.repoRoot ? order.confirmOpenIdentity(ticket, snapshot) : null;
    const hydration = apply(snapshot);
    return reveal ? Promise.all([hydration, apply(reveal)]) : hydration;
  }

  function submit(
    key: string,
    request: FocusRequest,
    send: () => Promise<Snapshot>,
    correction = false,
  ) {
    const ticket = order.begin(request, correction, correct);
    return run(key, async () => {
      let snapshot: Snapshot;
      try {
        snapshot = await send();
      } catch (err) {
        const fallback = order.finish(
          ticket,
          null,
          err instanceof ApiError && err.code === "NETWORK_ERROR",
        );
        if (fallback) await apply(fallback);
        throw err;
      }
      const hydration = applyReply(ticket, snapshot);
      order.finish(ticket, snapshot.revision, false);
      await hydration;
      return snapshot;
    });
  }
  function correct(id: string) {
    void submit(`focus:${id}`, { workspaceId: id }, () => api.focusWorkspace(id), true);
  }
  const focus = (id: string, onAccepted?: () => void, onRejected?: () => void) =>
    submit(`focus:${id}`, { workspaceId: id, onAccepted, onRejected }, () =>
      api.focusWorkspace(id),
    );
  return {
    focus,
    open: (repoRoot: string) =>
      submit("open-workspace", { workspaceId: null, repoRoot }, () => api.openWorkspace(repoRoot)),
  };
}
