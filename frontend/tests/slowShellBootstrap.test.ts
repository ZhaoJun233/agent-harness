// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type LockbayStateResult, useLockbayState } from "../src/hooks/useLockbayState";

import { idleDiagnostics } from "./diagnosticsFixture";

const listeners = new Map<string, (event: { payload: string }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: string }) => void) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
}));

const responses: Record<string, unknown> = {
  "/api/health": {
    status: "ok",
    app: "lockbay",
    workspaces_count: 0,
    total_active_agents: 0,
    active_workspace_id: null,
    active_workspace: null,
    parent_pid: null,
  },
  "/api/auth/ws-ticket": { ticket: "once", expires_in_secs: 30 },
  "/api/diagnostics": idleDiagnostics,
  "/api/presets": [],
  "/api/workspaces": {
    revision: 1,
    workspaces: [],
    active_workspace_id: null,
    recent_workspaces: [],
  },
};
const fetchMock = vi.fn<typeof fetch>(async (url) => {
  const body = responses[new URL(String(url)).pathname];
  return new Response(JSON.stringify(body));
});
const socket = vi.fn(() => ({ readyState: 0, close: vi.fn() }));
let state: LockbayStateResult;
let root: Root;

function Probe() {
  state = useLockbayState();
  return null;
}

function expectOnlyHealth(count: number) {
  expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(
    Array(count).fill("/api/health"),
  );
  expect(socket).not.toHaveBeenCalled();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("__LOCKBAY_AUTH__", Object.freeze({ managedByShell: true }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", socket);
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  await vi.dynamicImportSettled();
  expect(state.bootPhase).toBe("connecting");
  expectOnlyHealth(1);
});

afterEach(async () => {
  await act(async () => root.unmount());
  listeners.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("waits through polling and manual retry, then immediately uses the late shell token", async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1600);
  });
  expect(state.bootPhase).toBe("connecting");
  expectOnlyHealth(3);
  await act(async () => state.retryBootstrap());
  expect(state.bootPhase).toBe("connecting");
  expectOnlyHealth(4);

  vi.stubGlobal("__LOCKBAY_AUTH__", Object.freeze({ managedByShell: true, token: "feed1234" }));
  await act(async () => {
    window.dispatchEvent(new Event("lockbay-auth-ready"));
  });
  expect(state.bootPhase).toBe("ready");
  const requests = fetchMock.mock.calls.filter(([url]) => !String(url).endsWith("/api/health"));
  expect(requests.map(([url]) => new URL(String(url)).pathname).sort()).toEqual([
    "/api/auth/ws-ticket",
    "/api/diagnostics",
    "/api/presets",
    "/api/workspaces",
  ]);
  for (const [, init] of requests) {
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer feed1234");
  }
  expect(socket).toHaveBeenCalledTimes(1);
  expect(socket).toHaveBeenCalledWith(expect.stringContaining("/ws/events?ticket=once"));
});

it("stops probing on a terminal shell timeout and keeps the failure diagnostic", async () => {
  const message = "等待 lockbayd 监听端口并轮换控制面令牌超时";
  vi.stubGlobal("__LOCKBAY_DAEMON_ERROR__", message);
  vi.stubGlobal("__LOCKBAY_DAEMON_TERMINATED__", true);
  await act(async () => {
    listeners.get("lockbay://daemon-failed")?.({ payload: message });
  });
  expect(state.bootPhase).toBe("daemon_failed");
  await act(async () => state.retryBootstrap());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1600);
  });
  expect(state.bootPhase).toBe("daemon_failed");
  expect(state.bootMessage).toBe(message);
  expectOnlyHealth(1);
});

it("recovers a terminal failure recorded before the Tauri listener was ready", async () => {
  vi.stubGlobal("__LOCKBAY_DAEMON_ERROR__", "lockbayd exited");
  vi.stubGlobal("__LOCKBAY_DAEMON_TERMINATED__", true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });
  expect(state.bootPhase).toBe("daemon_failed");
  expect(state.bootMessage).toBe("lockbayd exited");
  expectOnlyHealth(1);
});
