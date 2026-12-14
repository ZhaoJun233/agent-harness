import { expect, it, vi } from "vitest";
import {
  applyScopedWsEvent,
  applyWorkspaceHydration,
  applyWorkspacesSnapshot,
  EMPTY_MULTI_WORKSPACE_STORE,
} from "../src/hooks/multiWorkspaceReducer";
import { createMetadataAuthority } from "../src/hooks/workspaceGitMetadata";

const instance = "a".repeat(32);
const sample = (mount: number, sequence: number, source = instance) => ({
  workspace_id: "one",
  repo_root: "/one",
  is_git_repo: true,
  branch: `branch-${mount}-${sequence}`,
  head_commit: `head-${mount}-${sequence}`,
  metadata_version: { instance: source, mount, sequence },
  active_agents: 0,
  orchestrator_running: false,
  pending_approvals: 0,
});
const other = { ...sample(1, 1), workspace_id: "two", repo_root: "/two" };
const snapshot = (item: ReturnType<typeof sample>, revision: number) => ({
  revision,
  workspaces: [item, other],
  active_workspace_id: revision === 7 ? "two" : "one",
  recent_workspaces: [],
});
const event = (item: ReturnType<typeof sample>) => ({
  type: "workspace_changed" as const,
  workspace_id: item.workspace_id,
  payload: { ...item, recent_workspaces: [] },
});

it("keeps both Git projections monotone under all 24 WS, snapshot and hydration orders", () => {
  const seed = sample(1, 1);
  const initial = applyScopedWsEvent(
    applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, snapshot(seed, 7)),
    event(seed),
  );
  const samples = [seed, sample(1, 99), sample(2, 1), sample(2, 2), sample(2, 3)];
  function deliver(store: typeof initial, index: number) {
    const incoming = samples[index];
    if (!incoming) throw new Error("missing sample");
    if (index === 3)
      return applyWorkspaceHydration(store, "one", { info: event(incoming).payload });
    if (index === 4) return applyWorkspacesSnapshot(store, snapshot(incoming, 6));
    return applyScopedWsEvent(store, event(incoming));
  }
  let orders = 0;
  function visit(store: typeof initial, newest: number, remaining: number[]) {
    if (!remaining.length) orders++;
    for (const index of remaining) {
      const next = deliver(store, index);
      const winner = Math.max(newest, index);
      const expected = samples[winner];
      if (!expected) throw new Error("missing winner");
      const { metadata_version, branch, head_commit } = expected;
      const slice = next.workspacesById.one;
      for (const view of [slice?.summary, slice?.info]) {
        expect(view).toMatchObject({ metadata_version, branch, head_commit });
      }
      expect(next.workspacesById.two).toBe(initial.workspacesById.two);
      expect(next.activeWorkspaceId).toBe("two");
      expect(next.lastRevision).toBe(7);
      visit(
        next,
        winner,
        remaining.filter((value) => value !== index),
      );
    }
  }
  visit(initial, 0, [1, 2, 3, 4]);
  expect(orders).toBe(24);
});

it("rejects duplicate revisions with changed content and retired instance events", () => {
  const authority = createMetadataAuthority();
  const reset = vi.fn();
  const fresh = sample(2, 3);
  const original = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, snapshot(fresh, 7));
  const replay = applyScopedWsEvent(original, event({ ...fresh, branch: "stale" }));
  expect(replay.workspacesById.one?.summary).toEqual(fresh);
  expect(replay.workspacesById.one?.info?.branch).toBe(fresh.branch);
  const replacement = "b".repeat(32);
  expect(authority.confirm(instance, reset)).toBe(true);
  const restarted = event(sample(1, 1, replacement));
  expect(authority.acceptsEvent(restarted)).toBe(false);
  expect(authority.confirm(replacement, reset)).toBe(true);
  expect(authority.acceptsEvent(restarted)).toBe(true);
  expect(authority.acceptsEvent(event(sample(99, 99)))).toBe(false);
  expect(authority.acceptsSnapshot([fresh])).toBe(false);
  expect(authority.confirm(instance, reset)).toBe(false);
  expect(reset).toHaveBeenCalledTimes(1);
});
