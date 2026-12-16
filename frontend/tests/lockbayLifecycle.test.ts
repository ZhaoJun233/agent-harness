// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type LockbayStateResult, useLockbayState } from "../src/hooks/useLockbayState";
import type { WsEvent } from "../src/types/protocol";
import { idleDiagnostics } from "./diagnosticsFixture";

const mocks = vi.hoisted(() => ({
  tasks: vi.fn<() => Promise<never[]>>(),
  destroy: vi.fn(),
  stop: vi.fn(),
  socket: vi.fn<(options: { onEvent: (event: WsEvent) => void }) => { dispose(): void }>(),
}));
const workspace = {
  workspace_id: "ws-fixture",
  repo_root: "fixture",
  branch: "main",
  head_commit: "old",
  is_git_repo: true,
  recent_workspaces: [],
};
const workspaceSummary = {
  workspace_id: "ws-fixture",
  repo_root: "fixture",
  branch: "main",
  head_commit: "old",
  is_git_repo: true,
  active_agents: 1,
  orchestrator_running: true,
  pending_approvals: 0,
};
vi.mock("../src/services/apiClient", async (load) => ({
  ...(await load<object>()),
  createApiClient: () => ({
    baseUrl: "http://127.0.0.1:18420",
    checkHealth: async () => ({
      status: "ok",
      app: "lockbay",
      workspaces_count: 1,
      total_active_agents: 1,
      active_workspace_id: "ws-fixture",
      active_workspace: workspace,
      parent_pid: null,
    }),
    listWorkspaces: async () => ({
      revision: 1,
      workspaces: [workspaceSummary],
      active_workspace_id: "ws-fixture",
      recent_workspaces: [],
    }),
    listTasks: mocks.tasks,
    listPresets: async () => [],
    listApprovals: async () => [],
    getAgents: async () => ({ agents: [], orchestrator_running: true, auto_fix_enabled: true }),
    stopOrchestrator: mocks.stop,
  }),
}));
vi.mock("../src/services/wsClient", () => ({ createEventsSocket: mocks.socket }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ destroy: mocks.destroy, onCloseRequested: async () => () => {} }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

let state: LockbayStateResult;
let root: Root;
function Probe() {
  state = useLockbayState();
  return null;
}
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json(idleDiagnostics));
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  mocks.tasks.mockResolvedValue([]);
  mocks.socket.mockReturnValue({ dispose: () => {} });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  expect(state.hasActiveWork).toBe(true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.unstubAllGlobals();
});

it("does not replace an observed workspace change with a slow health snapshot", async () => {
  let release = () => {};
  mocks.tasks.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve([]);
      }),
  );
  let refresh: Promise<void> | undefined;
  await act(async () => {
    refresh = state.refreshAll();
  });
  const socket = mocks.socket.mock.lastCall?.[0];
  expect(socket).toBeDefined();
  await act(async () =>
    socket?.onEvent({
      type: "workspace_changed",
      workspace_id: "ws-fixture",
      payload: { ...workspace, head_commit: "merged" },
    }),
  );
  await act(async () => {
    release();
    await refresh;
  });
  expect(state.workspace?.head_commit).toBe("merged");
});

it("asks again after both stop and window destruction fail", async () => {
  mocks.stop.mockRejectedValue(new Error("stop timeout"));
  mocks.destroy.mockRejectedValue(new Error("destroy failed"));
  await act(async () => state.closeGuard.exitApp());
  await act(async () => state.closeGuard.confirmForceClose());
  expect(state.closeGuard.forceClosing).toBe(false);
  await act(async () => state.closeGuard.cancelClose());
  await act(async () => state.closeGuard.exitApp());
  expect(state.closeGuard.closeConfirmOpen).toBe(true);
  expect(mocks.destroy).toHaveBeenCalledTimes(1);
});
