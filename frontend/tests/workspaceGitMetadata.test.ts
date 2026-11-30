import { expect, it, vi } from "vitest";
import {
  applyScopedWsEvent,
  applyWorkspacesSnapshot,
  EMPTY_MULTI_WORKSPACE_STORE,
} from "../src/hooks/multiWorkspaceReducer";
import { applyVersionedMetadata, createMetadataAuthority } from "../src/hooks/workspaceGitMetadata";
import {
  WorkspaceInfoSchema,
  type WorkspaceSummary,
  WorkspaceSummarySchema,
} from "../src/types/workspaces";

const legacy = {
  workspace_id: "repo",
  repo_root: "/repo",
  head_commit: null,
  branch: null,
  is_git_repo: false,
  active_agents: 0,
  orchestrator_running: false,
  pending_approvals: 0,
};
const version = (mount: number, sequence: number) => ({
  instance: "a".repeat(32),
  mount,
  sequence,
});
const snapshot = (workspace: WorkspaceSummary, revision: number) => ({
  workspaces: [workspace],
  revision,
  active_workspace_id: workspace.workspace_id,
  recent_workspaces: [workspace.repo_root],
});

it("keeps legacy inputs optional and validates safe counters on both wire models", () => {
  for (const schema of [WorkspaceInfoSchema, WorkspaceSummarySchema]) {
    const data = { ...legacy, recent_workspaces: [] };
    expect(schema.parse(data).metadata_version).toBeUndefined();
    expect(schema.parse({ ...data, metadata_version: null }).metadata_version).toBeNull();
    for (const sequence of [-1, 0, 0.5, true, "1", 2 ** 53]) {
      expect(
        schema.safeParse({ ...data, metadata_version: { ...version(1, 1), sequence } }).success,
      ).toBe(false);
    }
    expect(schema.safeParse({ ...data, metadata_version: version(1, 1) }).success).toBe(true);
  }
});

it("merges only Git fields from a newer sample even when navigation is stale", () => {
  const first = { ...legacy, metadata_version: version(1, 1) };
  const live = {
    ...first,
    branch: "main",
    head_commit: "hash",
    is_git_repo: true,
    metadata_version: version(1, 2),
    active_agents: 3,
  };
  let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, snapshot(first, 7));
  store = applyWorkspacesSnapshot(store, {
    ...snapshot(live, 6),
    active_workspace_id: null,
    recent_workspaces: [],
  });
  expect(store.activeWorkspaceId).toBe(legacy.workspace_id);
  expect(store.lastRevision).toBe(7);
  expect(store.recentWorkspaces).toEqual([legacy.repo_root]);
  expect(store.workspacesById.repo?.summary).toEqual({ ...live, active_agents: 0 });
  store = applyScopedWsEvent(store, {
    type: "workspace_changed",
    workspace_id: legacy.workspace_id,
    payload: { ...legacy, recent_workspaces: [] },
  });
  store = applyWorkspacesSnapshot(store, snapshot({ ...legacy, pending_approvals: 2 }, 8));
  expect(store.workspacesById.repo?.info).toMatchObject({
    head_commit: "hash",
    branch: "main",
    is_git_repo: true,
    metadata_version: live.metadata_version,
  });
  expect(store.workspacesById.repo?.summary.pending_approvals).toBe(2);
  const remount = { ...first, metadata_version: version(2, 1) };
  store = applyWorkspacesSnapshot(store, snapshot(remount, 9));
  expect(applyVersionedMetadata(store, [live])).toBe(store);
  expect(store.workspacesById.repo?.info).toMatchObject({
    head_commit: null,
    metadata_version: remount.metadata_version,
  });
});

it("a verified replacement retires its predecessor; same-instance reconnect keeps the clock", () => {
  const authority = createMetadataAuthority();
  const reset = vi.fn();
  for (const instance of ["a", "a", "b"]) expect(authority.confirm(instance, reset)).toBe(true);
  expect(authority.confirm("a", reset)).toBe(false);
  expect(authority.accepts("a")).toBe(false);
  expect(authority.accepts("b")).toBe(true);
  expect(reset).toHaveBeenCalledTimes(1);
});
