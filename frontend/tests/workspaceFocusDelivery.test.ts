import { expect, it, vi } from "vitest";
import {
  applyScopedWsEvent,
  applyWorkspacesSnapshot,
  EMPTY_MULTI_WORKSPACE_STORE,
  showWorkspace,
} from "../src/hooks/multiWorkspaceReducer";
import {
  createOrderedFocus,
  createWorkspaceFocusOrder,
  type FocusUpdate,
} from "../src/hooks/workspaceFocusOrder";
import { ApiError } from "../src/services/apiErrors";
import type { WorkspacesSnapshotResponse } from "../src/types/workspaces";

function snapshot(id: string, revision: number): WorkspacesSnapshotResponse {
  return {
    active_workspace_id: id,
    revision,
    recent_workspaces: [`/recent/${revision}`],
    workspaces: ["A", "B", "C"].map((workspace_id) => ({
      workspace_id,
      repo_root: `/repo/${workspace_id}`,
      head_commit: null,
      branch: "main",
      is_git_repo: true,
      active_agents: 0,
      pending_approvals: 0,
      orchestrator_running: false,
    })),
  };
}

function transport() {
  const order = createWorkspaceFocusOrder();
  let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, order.project(snapshot("A", 1)));
  let slot = 1;
  const apply = async (next: FocusUpdate) => {
    if ("revision" in next && next.revision < store.lastRevision) return;
    const updated =
      "showWorkspaceId" in next
        ? showWorkspace(store, next.showWorkspaceId)
        : applyWorkspacesSnapshot(store, order.project(next));
    if (store.activeWorkspaceId !== updated.activeWorkspaceId) slot = 1;
    store = updated;
  };
  const send = vi.fn((_target: string) => {
    let resolve!: (value: WorkspacesSnapshotResponse) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<WorkspacesSnapshotResponse>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    return {
      promise,
      reply: resolve,
      lose: () => reject(new ApiError(0, "NETWORK_ERROR", "lost")),
    };
  });
  const api = (id: string) => send(id).promise;
  const actions = createOrderedFocus(
    order,
    { focusWorkspace: api, openWorkspace: api },
    apply,
    (_key, operation) => operation().catch(() => null),
  );
  return {
    apply: async (message: WorkspacesSnapshotResponse) => {
      await apply(message);
      order.observeBroadcast(message);
    },
    send,
    actions,
    focus: (id: string, n: number) =>
      actions.focus(id, () => {
        slot = n;
      }),
    selectLocal: (n: number) => {
      order.retain(store.activeWorkspaceId);
      slot = n;
    },
    screen: () => [store.activeWorkspaceId, slot, store.recentWorkspaces],
    head: (id: string) => store.workspacesById[id]?.summary.head_commit,
    changeHead: (id: string, head: string) => {
      const summary = store.workspacesById[id]?.summary;
      if (!summary) throw new Error(`Missing workspace ${id}`);
      store = applyScopedWsEvent(store, {
        type: "workspace_changed",
        workspace_id: id,
        payload: { ...summary, head_commit: head, recent_workspaces: store.recentWorkspaces },
      });
    },
    request: (index: number) => send.mock.results[index]?.value,
  };
}

it.each([0, 1])(
  "credits the first B revision only to the B request whose HTTP confirms it (%i)",
  async (first) => {
    const ui = transport();
    const requests = [ui.focus("B", 4), ui.focus("B", 2), ui.focus("C", 3)];
    await ui.apply(snapshot("B", 2));
    ui.request(first)?.reply(snapshot("B", 2));
    await requests[first];
    await ui.apply(snapshot("C", 3));
    ui.request(2)?.reply(snapshot("C", 3));
    await requests[2];
    ui.request(1 - first)?.lose();
    await requests[1 - first];
    await ui.apply(snapshot("B", 4));
    expect(ui.screen()).toEqual(["C", 3, ["/recent/4"]]);
    expect(ui.send.mock.calls.flat()).toEqual(["B", "B", "C", "C"]);
    ui.request(3)?.reply(snapshot("C", 5));
    await ui.apply(snapshot("C", 5));
    expect(ui.screen()).toEqual(["C", 3, ["/recent/5"]]);
  },
);

it("does not roll back the chosen slot or resend while a correction lacks its HTTP reply", async () => {
  const ui = transport();
  const first = ui.focus("B", 4);
  ui.selectLocal(2);
  ui.request(0)?.reply(snapshot("B", 2));
  await first;
  ui.request(1)?.lose();
  await Promise.resolve();
  await ui.apply(snapshot("B", 2));
  expect(ui.screen()).toEqual(["A", 2, ["/recent/2"]]);
  await ui.apply(snapshot("A", 3));
  expect(ui.screen()).toEqual(["A", 2, ["/recent/3"]]);
  expect(ui.send.mock.calls.flat()).toEqual(["B", "A"]);
  await ui.apply(snapshot("B", 4));
  expect(ui.screen()).toEqual(["B", 1, ["/recent/4"]]);
});

it("binds the opened workspace ID without replaying its older directory list", async () => {
  const ui = transport();
  const first = ui.focus("B", 4);
  ui.selectLocal(2);
  const opened = ui.actions.open("/synthetic/alias");
  ui.request(0)?.reply(snapshot("B", 3));
  await first;
  await ui.apply(snapshot("B", 2));
  await ui.apply(snapshot("B", 3));
  ui.request(1)?.reply(snapshot("B", 2));
  await opened;
  expect(ui.screen()).toEqual(["B", 1, ["/recent/3"]]);
  expect(ui.send.mock.calls.flat()).toEqual(["B", "/synthetic/alias"]);
});

it("accounts for a lost B response behind a newer C snapshot without masking the next external B", async () => {
  const ui = transport();
  const lost = ui.focus("B", 4);
  const newest = ui.focus("C", 3);
  ui.request(1)?.reply(snapshot("C", 3));
  await newest;
  ui.request(0)?.lose();
  await lost;
  await ui.apply(snapshot("B", 2));
  await ui.apply(snapshot("C", 3));
  expect(ui.screen()).toEqual(["C", 3, ["/recent/3"]]);
  await ui.apply(snapshot("B", 4));
  expect(ui.screen()).toEqual(["B", 1, ["/recent/4"]]);
  expect(ui.send.mock.calls.flat()).toEqual(["B", "C"]);
});

it.each([true, false])(
  "reveals the accepted slot on corrected arrival, WS first=%s",
  async (wsFirst) => {
    const ui = transport();
    const old = ui.focus("B", 4);
    const chosen = ui.focus("C", 3);
    ui.request(0)?.reply(snapshot("B", 12));
    await old;
    await ui.apply(snapshot("C", 11));
    await ui.apply(snapshot("B", 12));
    ui.request(1)?.reply(snapshot("C", 11));
    await chosen;
    const arrive = () => ui.apply(snapshot("C", 13));
    if (wsFirst) await arrive();
    ui.request(2)?.lose();
    await Promise.resolve();
    if (!wsFirst) await arrive();
    expect(ui.screen()).toEqual(["C", 3, ["/recent/13"]]);
    expect(ui.send.mock.calls.flat()).toEqual(["B", "C", "C"]);
  },
);

it.each(["/repo/B", "/alias"])(
  "aligns focus without replaying scoped metadata on open %s",
  async (path) => {
    const ui = transport();
    const old = ui.focus("B", 4);
    ui.selectLocal(2);
    const opened = ui.actions.open(path);
    ui.request(0)?.reply(snapshot("B", 8));
    await old;
    await ui.apply(snapshot("B", 7));
    await ui.apply(snapshot("B", 8));
    ui.changeHead("B", "a".repeat(40));
    ui.request(1)?.reply(snapshot("B", 7));
    await opened;
    expect(ui.screen()).toEqual(["B", 1, ["/recent/8"]]);
    expect(ui.head("B")).toBe("a".repeat(40));
  },
);

it("does not assign an unresolved open's broadcast to a lost focus on the same workspace", async () => {
  const ui = transport();
  const old = ui.focus("B", 4);
  ui.selectLocal(2);
  const opened = ui.actions.open("/other/name");
  ui.request(0)?.lose();
  await old;
  await ui.apply(snapshot("B", 21));
  ui.request(1)?.reply(snapshot("B", 21));
  await opened;
  const newest = ui.focus("C", 3);
  ui.request(2)?.reply(snapshot("C", 22));
  await newest;
  await ui.apply(snapshot("C", 22));
  await ui.apply(snapshot("B", 23));
  expect(ui.screen()).toEqual(["C", 3, ["/recent/23"]]);
  expect(ui.send.mock.calls.flat()).toEqual(["B", "/other/name", "C", "C"]);
  ui.request(3)?.reply(snapshot("C", 24));
  await ui.apply(snapshot("C", 24));
  const next = ui.focus("B", 2);
  ui.request(4)?.reply(snapshot("B", 25));
  await next;
  expect(ui.screen()).toEqual(["B", 2, ["/recent/25"]]);
});
