// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloseConfirmModal } from "../src/components/CloseConfirmModal";
import { readLayoutPrefsFromStorage } from "../src/hooks/layoutPrefsMigration";
import { LAYOUT_PREFS_V2_KEY, LEGACY_LAYOUT_PREFS_V2_KEY } from "../src/hooks/layoutPrefsSchema";
import {
  LEGACY_RECENT_URLS_KEY,
  RECENT_URLS_KEY,
  readRecentPreviewUrls,
} from "../src/hooks/previewSessionState";
import {
  ALIAS_STORAGE_KEY,
  LEGACY_ALIAS_STORAGE_KEY,
  useAgentAliases,
} from "../src/hooks/useAgentAliases";
import { runWindowOnlyCloseFlow } from "../src/hooks/useCloseGuard";
import {
  initThemeBeforeMount,
  LEGACY_TERMINAL_FORCE_DARK_KEY,
  LEGACY_THEME_MODE_KEY,
  TERMINAL_FORCE_DARK_KEY,
  THEME_MODE_KEY,
  useThemePreference,
} from "../src/hooks/useThemePreference";
import { createApiClient } from "../src/services/apiClient";
import {
  consumeDevBootstrapToken,
  isAwaitingShellAuthToken,
  setRuntimeAuthToken,
} from "../src/services/apiErrors";
import { createEventsSocket, createTerminalSocket } from "../src/services/wsClient";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
  }
  triggerOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  triggerClose(code: number): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function MigrationProbe(props: {
  readonly onSnapshot: (forceDark: boolean, alias: string) => void;
}) {
  const theme = useThemePreference();
  const { aliases } = useAgentAliases("E:/repo-x");
  props.onSnapshot(theme.terminalForceDark, aliases["agent-1"] ?? "");
  return null;
}

describe("Phase 1b auth, ws-ticket, storage migration, and close guard", () => {
  const originalFetch = globalThis.fetch;
  const originalWs = globalThis.WebSocket;
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.localStorage.clear();
    window.sessionStorage.clear();
    setRuntimeAuthToken(null);
    delete (globalThis as Record<string, unknown>).__LOCKBAY_AUTH__;
    MockWebSocket.instances = [];
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    container.remove();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWs;
    setRuntimeAuthToken(null);
    delete (globalThis as Record<string, unknown>).__LOCKBAY_AUTH__;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("injects memory Bearer token without touching storage and accepts lockbay health fingerprint", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    (globalThis as Record<string, unknown>).__LOCKBAY_AUTH__ = Object.freeze({
      token: "mem-secret-token-xyz",
      managedByShell: true,
    });

    const api = createApiClient("http://127.0.0.1:18420");
    fetchMock.mockResolvedValueOnce(
      jsonResp({
        status: "ok",
        app: "lockbay",
        workspaces_count: 1,
        total_active_agents: 0,
        active_workspace_id: null,
        active_workspace: null,
        parent_pid: null,
      }),
    );
    const health = await api.checkHealth();
    expect(health.app).toBe("lockbay");

    fetchMock.mockResolvedValueOnce(jsonResp([]));
    await api.listPresets();
    const [, init] = fetchMock.mock.calls[1] ?? [];
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer mem-secret-token-xyz");
    expect(headers.get("X-Lockbay-Client")).toBe("desktop-ui");
    expect(headers.has("X-Harness-Client")).toBe(false);
    // 严禁把控制面 Token 写入 localStorage 或 sessionStorage。
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("consumes dev bootstrap token from URL hash into memory and strips hash", () => {
    window.history.replaceState(null, "", "/?view=grid#lockbay_token=dev-boot-123&tab=1");
    expect(consumeDevBootstrapToken()).toBe("dev-boot-123");
    expect(window.location.hash).not.toContain("lockbay_token");
    expect(window.localStorage.length).toBe(0);
  });

  it("defers bootstrap readiness while managed shell awaits rotated daemon token", () => {
    setRuntimeAuthToken(null);
    const globals = globalThis as {
      __LOCKBAY_AUTH__?: { token?: string; managedByShell?: boolean };
    };
    globals.__LOCKBAY_AUTH__ = { managedByShell: false };
    expect(isAwaitingShellAuthToken()).toBe(false);
    globals.__LOCKBAY_AUTH__ = { managedByShell: true };
    expect(isAwaitingShellAuthToken()).toBe(true);
    globals.__LOCKBAY_AUTH__ = { token: "fresh-rotated-token", managedByShell: true };
    expect(isAwaitingShellAuthToken()).toBe(false);
    delete globals.__LOCKBAY_AUTH__;
  });

  it("exchanges short-lived ws-ticket before connecting and refreshes ticket on reconnect", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    setRuntimeAuthToken("long-lived-daemon-token");

    fetchMock
      .mockResolvedValueOnce(jsonResp({ ticket: "ticket-alpha", expires_in_secs: 30 }))
      .mockResolvedValueOnce(jsonResp({ ticket: "ticket-beta", expires_in_secs: 30 }))
      .mockResolvedValueOnce(jsonResp({ ticket: "ticket-gamma", expires_in_secs: 30 }));

    const evHandle = createEventsSocket({
      baseUrl: "http://127.0.0.1:18420",
      onEvent: () => {},
    });
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const firstWs = MockWebSocket.instances[0];
    expect(firstWs?.url).toBe("ws://127.0.0.1:18420/ws/events?ticket=ticket-alpha");
    expect(firstWs?.url).not.toContain("long-lived-daemon-token");

    // 断线重连后必须向后端重新申请全新单次票据。
    firstWs?.triggerOpen();
    firstWs?.triggerClose(1006);
    await vi.advanceTimersByTimeAsync(600);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    expect(MockWebSocket.instances[1]?.url).toBe(
      "ws://127.0.0.1:18420/ws/events?ticket=ticket-beta",
    );
    evHandle.dispose();

    const termHandle = createTerminalSocket({
      baseUrl: "http://127.0.0.1:18420",
      workspaceId: "ws-1",
      agentId: "agent-1",
      onData: () => {},
    });
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(3));
    expect(MockWebSocket.instances[2]?.url).toBe(
      "ws://127.0.0.1:18420/ws/terminal/ws-1/agent-1?ticket=ticket-gamma",
    );
    termHandle.dispose();
  });

  it("migrates legacy ah.* localStorage keys smoothly into lockbay.* without losing preferences", async () => {
    window.localStorage.setItem(
      LEGACY_LAYOUT_PREFS_V2_KEY,
      JSON.stringify({
        version: 2,
        sidebarWidth: 333,
        rightPanelRatio: 0.55,
        byRepo: {
          "E:/repo-x": {
            openSlotIds: ["agent-1", "agent-3"],
            splitDirection: "vertical",
            threePaneLayout: "top-main",
            colRatio: 0.62,
            rowRatio: 0.38,
          },
        },
      }),
    );
    window.localStorage.setItem(LEGACY_THEME_MODE_KEY, "light");
    window.localStorage.setItem(LEGACY_TERMINAL_FORCE_DARK_KEY, "true");
    window.localStorage.setItem(
      LEGACY_ALIAS_STORAGE_KEY,
      JSON.stringify({ "E:/repo-x": { "agent-1": "架构师" } }),
    );
    window.localStorage.setItem(
      LEGACY_RECENT_URLS_KEY,
      JSON.stringify(["http://127.0.0.1:3000/app"]),
    );

    const migratedLayout = readLayoutPrefsFromStorage(window.localStorage);
    expect(migratedLayout.sidebarWidth).toBe(333);
    expect(migratedLayout.rightPanelRatio).toBe(0.55);
    expect(migratedLayout.byRepo["E:/repo-x"]?.colRatio).toBe(0.62);
    expect(window.localStorage.getItem(LAYOUT_PREFS_V2_KEY)).not.toBeNull();

    expect(initThemeBeforeMount()).toBe("light");
    expect(window.localStorage.getItem(THEME_MODE_KEY)).toBe("light");

    let latestAlias = "";
    let latestForceDark = false;
    root = createRoot(container);
    await act(async () =>
      root?.render(
        createElement(MigrationProbe, {
          onSnapshot: (forceDark, alias) => {
            latestForceDark = forceDark;
            latestAlias = alias;
          },
        }),
      ),
    );
    expect(latestForceDark).toBe(true);
    expect(latestAlias).toBe("架构师");
    expect(window.localStorage.getItem(TERMINAL_FORCE_DARK_KEY)).toBe("true");
    expect(window.localStorage.getItem(ALIAS_STORAGE_KEY)).toContain("架构师");

    expect(readRecentPreviewUrls()).toEqual(["http://127.0.0.1:3000/app"]);
    expect(window.localStorage.getItem(RECENT_URLS_KEY)).toContain("127.0.0.1:3000");
  });

  it("supports two-choice close flow (window-only hide to tray vs stop-and-exit) while keeping dirty-tab guard", async () => {
    let busy = false;
    const hideWindow = vi.fn(async () => {});
    const onResetModal = vi.fn();
    const ok = await runWindowOnlyCloseFlow({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      hideWindow,
      onResetModal,
    });
    expect(ok).toBe(true);
    expect(hideWindow).toHaveBeenCalledTimes(1);
    expect(onResetModal).toHaveBeenCalledTimes(1);
    expect(busy).toBe(false);

    const onWindowOnly = vi.fn(async () => {});
    const onForceClose = vi.fn(async () => {});
    root = createRoot(container);
    await act(async () =>
      root?.render(
        createElement(CloseConfirmModal, {
          open: true,
          busy: false,
          dirtyTabCount: 2,
          activeWorkspaces: [
            {
              workspaceId: "ws-1",
              name: "myAgent",
              repoRoot: "E:/workspaces/demo-repo",
              activeAgents: 2,
              orchestratorRunning: true,
            },
          ],
          onCancel: () => {},
          onCloseWindowOnly: onWindowOnly,
          onConfirmForceClose: onForceClose,
        }),
      ),
    );

    expect(container.querySelector('[data-close-dirty-summary="true"]')?.textContent).toContain(
      "2 个文件",
    );
    const windowOnlyBtn = container.querySelector('[data-close-window-only="true"]');
    const forceStopBtn = container.querySelector('[data-close-force-stop="true"]');
    expect(windowOnlyBtn?.textContent).toContain("仅关闭桌面窗口");
    expect(forceStopBtn?.textContent).toContain("停止活跃任务并退出");

    await act(async () => {
      windowOnlyBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onWindowOnly).toHaveBeenCalledTimes(1);
    expect(onForceClose).toHaveBeenCalledTimes(0);

    await act(async () => {
      forceStopBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onForceClose).toHaveBeenCalledTimes(1);
  });
});
