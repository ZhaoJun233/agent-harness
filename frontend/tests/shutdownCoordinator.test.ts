// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloseConfirmModal } from "../src/components/CloseConfirmModal";
import {
  REQUEST_CLOSE_EVENT,
  requestShutdownActive,
  runCoordinatedShutdown,
  type ShutdownFailureState,
} from "../src/hooks/shutdownCoordinator";
import { type CloseGuardState, useCloseGuard } from "../src/hooks/useCloseGuard";
import { useDaemonDiagnostics } from "../src/hooks/useDaemonDiagnostics";
import {
  ApiError,
  clearRuntimeAuthCredentials,
  readExpectedParentPid,
  readRuntimeAuthToken,
  setRuntimeAuthToken,
} from "../src/services/apiErrors";
import { openAuthenticatedSocket } from "../src/services/wsTicket";
import { idleDiagnostics } from "./diagnosticsFixture";

const tauriMocks = vi.hoisted(() => ({
  destroy: vi.fn<() => Promise<void>>(),
  hide: vi.fn<() => Promise<void>>(),
  closeListeners: [] as Array<(event: { preventDefault: () => void }) => Promise<void>>,
  eventListeners: new Map<string, () => Promise<void>>(),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    destroy: tauriMocks.destroy,
    hide: tauriMocks.hide,
    onCloseRequested: async (cb: (event: { preventDefault: () => void }) => Promise<void>) => {
      tauriMocks.closeListeners.push(cb);
      return () => {
        const idx = tauriMocks.closeListeners.indexOf(cb);
        if (idx >= 0) tauriMocks.closeListeners.splice(idx, 1);
      };
    },
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (eventName: string, cb: () => Promise<void>) => {
    tauriMocks.eventListeners.set(eventName, cb);
    return () => {
      tauriMocks.eventListeners.delete(eventName);
    };
  },
}));

const BASE_URL = "http://127.0.0.1:18420";

function CloseGuardHarness(props: {
  readonly onGuard: (guard: CloseGuardState) => void;
  readonly onError: (err: unknown) => void;
  readonly renderModal?: boolean;
}) {
  const diagnostics = useDaemonDiagnostics(BASE_URL, true);
  const guard = useCloseGuard(diagnostics.active, vi.fn(), props.onError, [], {
    dirtyTabCount: 0,
    diagnostics,
    shutdownActive: () => requestShutdownActive(BASE_URL),
  });
  props.onGuard(guard);
  if (!props.renderModal) return null;
  return createElement(CloseConfirmModal, {
    open: guard.closeConfirmOpen,
    busy: guard.forceClosing,
    diagnostics,
    shutdownFailure: guard.shutdownFailure,
    onCancel: guard.cancelClose,
    onCloseWindowOnly: guard.confirmCloseWindowOnly,
    onConfirmForceClose: guard.confirmForceClose,
    onConfirmExplicitForceExit: guard.confirmExplicitForceExit,
  });
}

describe("shutdownCoordinator", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    tauriMocks.closeListeners.length = 0;
    tauriMocks.eventListeners.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setRuntimeAuthToken("secret-desktop-token");
    tauriMocks.destroy.mockResolvedValue();
    tauriMocks.hide.mockResolvedValue();
    host = document.createElement("div");
    document.body.append(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    host.remove();
    setRuntimeAuthToken(null);
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    Reflect.deleteProperty(globalThis, "__LOCKBAY_AUTH__");
    Reflect.deleteProperty(globalThis, "__LOCKBAY_EXPECTED_PARENT_PID__");
    Reflect.deleteProperty(globalThis, "__LOCKBAY_DAEMON_TERMINATED__");
    vi.unstubAllGlobals();
  });

  it("allows exit on can_exit=true and sends desktop auth + X-Lockbay-Client headers", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      Response.json({
        can_exit: true,
        all_stopped: true,
        stopped_goals: 2,
        stopped_slots: 1,
        failed: [],
        remaining: 0,
        workspaces: [
          {
            workspace_id: "ws-1",
            stopped_goals: 2,
            stopped_slots: 1,
            failed: [],
            remaining: 0,
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    let busy = false;
    const onFailure = vi.fn();
    const destroyWindow = vi.fn(async () => {});
    const ok = await runCoordinatedShutdown({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      stopActive: () => requestShutdownActive(BASE_URL),
      onFailure,
      onClearFailure: vi.fn(),
      destroyWindow,
      onResetModal: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
    expect(destroyWindow).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe(`${BASE_URL}/api/agent-os/shutdown-active`);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("X-Lockbay-Client")).toBe("desktop-ui");
    expect(headers.get("Authorization")).toBe("Bearer secret-desktop-token");
  });

  it("keeps window open with per-workspace failure details and succeeds on idempotent retry", async () => {
    let attempt = 0;
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      attempt += 1;
      if (attempt === 1) {
        return Response.json({
          can_exit: false,
          all_stopped: false,
          stopped_goals: 1,
          stopped_slots: 0,
          failed: [{ workspace_id: "ws-a", target_id: "goal-9", reason: "git worktree locked" }],
          remaining: 2,
          workspaces: [
            {
              workspace_id: "ws-a",
              stopped_goals: 1,
              stopped_slots: 0,
              failed: [
                { workspace_id: "ws-a", target_id: "goal-9", reason: "git worktree locked" },
              ],
              remaining: 1,
            },
            {
              workspace_id: "ws-b",
              stopped_goals: 0,
              stopped_slots: 0,
              failed: [
                {
                  workspace_id: "ws-b",
                  target_id: "worker-1",
                  reason: "slot worker-1 still running",
                },
              ],
              remaining: 1,
            },
          ],
        });
      }
      return Response.json({
        can_exit: true,
        all_stopped: true,
        stopped_goals: 2,
        stopped_slots: 1,
        failed: [],
        remaining: 0,
        workspaces: [],
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    let busy = false;
    let failure: ShutdownFailureState | null = null;
    const destroyWindow = vi.fn(async () => {});
    const deps = {
      isBusy: () => busy,
      setBusy: (next: boolean) => {
        busy = next;
      },
      stopActive: () => requestShutdownActive(BASE_URL),
      onFailure: (next: ShutdownFailureState) => {
        failure = next;
      },
      onClearFailure: () => {
        failure = null;
      },
      destroyWindow,
      onResetModal: vi.fn(),
    };

    const first = await runCoordinatedShutdown(deps);
    expect(first).toBe(false);
    expect(busy).toBe(false);
    expect(destroyWindow).not.toHaveBeenCalled();
    expect(failure).not.toBeNull();
    const captured = failure as unknown as ShutdownFailureState;
    expect(captured.remaining).toBe(2);
    expect(captured.failures).toHaveLength(2);
    expect(captured.failures[0]).toEqual({
      workspaceId: "ws-a",
      targetId: "goal-9",
      reason: "git worktree locked",
    });
    expect(captured.failures[1]).toEqual({
      workspaceId: "ws-b",
      targetId: "worker-1",
      reason: "slot worker-1 still running",
    });

    root = createRoot(host);
    const retrySpy = vi.fn(async () => {});
    const explicitForceSpy = vi.fn(async () => {});
    await act(async () =>
      root?.render(
        createElement(CloseConfirmModal, {
          open: true,
          busy: false,
          shutdownFailure: captured,
          onCancel: () => {},
          onConfirmForceClose: retrySpy,
          onConfirmExplicitForceExit: explicitForceSpy,
        }),
      ),
    );
    const panel = host.querySelector('[data-close-shutdown-failure="true"]');
    expect(panel?.textContent).toContain("ws-a");
    expect(panel?.textContent).toContain("goal-9");
    expect(panel?.textContent).toContain("git worktree locked");
    expect(panel?.textContent).toContain("ws-b");
    expect(panel?.textContent).toContain("剩余：2");
    expect(host.querySelector('[data-close-force-stop="true"]')?.textContent).toBe("重试停止");
    expect(host.querySelector('[data-close-explicit-force-exit="true"]')?.textContent).toBe(
      "强制退出",
    );

    const second = await runCoordinatedShutdown(deps);
    expect(second).toBe(true);
    expect(failure).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(destroyWindow).toHaveBeenCalledTimes(1);
  });

  it("reports HTTP 500 or network errors explicitly, keeps window open, and allows explicit force exit", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/agent-os/shutdown-active")) {
        return new Response(JSON.stringify({ code: "INTERNAL_ERROR", message: "daemon busy" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return Response.json({
        ...idleDiagnostics,
        active_goals_count: 1,
        active_processes_count: 2,
      });
    });

    const onError = vi.fn();
    let guard!: CloseGuardState;
    root = createRoot(host);
    await act(async () =>
      root?.render(
        createElement(CloseGuardHarness, {
          onGuard: (next) => {
            guard = next;
          },
          onError,
          renderModal: true,
        }),
      ),
    );
    await act(async () => guard.exitApp());
    expect(guard.closeConfirmOpen).toBe(true);

    await act(async () => guard.confirmForceClose());
    expect(tauriMocks.destroy).not.toHaveBeenCalled();
    expect(guard.closeConfirmOpen).toBe(true);
    expect(guard.shutdownFailure?.message).toContain("daemon busy");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(ApiError);

    const forceExitBtn = host.querySelector<HTMLButtonElement>(
      '[data-close-explicit-force-exit="true"]',
    );
    expect(forceExitBtn).not.toBeNull();
    await act(async () => {
      forceExitBtn?.click();
    });
    expect(tauriMocks.destroy).toHaveBeenCalledTimes(1);
  });

  it("routes Tauri tray lockbay://request-close through the unified confirm and shutdown flow", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    let activeGoals = 0;
    const shutdownCalls = vi.fn();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/agent-os/shutdown-active")) {
        shutdownCalls();
        return Response.json({
          can_exit: true,
          all_stopped: true,
          stopped_goals: 1,
          stopped_slots: 0,
          failed: [],
          remaining: 0,
          workspaces: [],
        });
      }
      return Response.json({
        ...idleDiagnostics,
        active_goals_count: activeGoals,
        active_processes_count: activeGoals,
      });
    });

    let guard!: CloseGuardState;
    root = createRoot(host);
    await act(async () =>
      root?.render(
        createElement(CloseGuardHarness, {
          onGuard: (next) => {
            guard = next;
          },
          onError: vi.fn(),
        }),
      ),
    );
    await vi.waitFor(() => expect(tauriMocks.eventListeners.has(REQUEST_CLOSE_EVENT)).toBe(true));

    await act(async () => tauriMocks.eventListeners.get(REQUEST_CLOSE_EVENT)?.());
    expect(guard.closeConfirmOpen).toBe(false);
    expect(tauriMocks.destroy).toHaveBeenCalledTimes(1);

    activeGoals = 1;
    tauriMocks.destroy.mockClear();
    await act(async () => tauriMocks.eventListeners.get(REQUEST_CLOSE_EVENT)?.());
    expect(guard.closeConfirmOpen).toBe(true);
    expect(tauriMocks.destroy).not.toHaveBeenCalled();

    await act(async () => guard.confirmForceClose());
    expect(shutdownCalls).toHaveBeenCalledTimes(1);
    expect(tauriMocks.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects missing workspaces, missing/false all_stopped, or loose string failed items without destroying window", async () => {
    const invalidPayloads: readonly Record<string, unknown>[] = [
      {
        can_exit: true,
        all_stopped: true,
        stopped_goals: 0,
        stopped_slots: 0,
        failed: [],
        remaining: 0,
      },
      {
        can_exit: true,
        stopped_goals: 0,
        stopped_slots: 0,
        failed: [],
        remaining: 0,
        workspaces: [],
      },
      {
        can_exit: true,
        all_stopped: false,
        stopped_goals: 0,
        stopped_slots: 0,
        failed: [],
        remaining: 0,
        workspaces: [],
      },
      {
        can_exit: false,
        all_stopped: false,
        stopped_goals: 0,
        stopped_slots: 0,
        failed: ["loose string error"],
        remaining: 1,
        workspaces: [],
      },
    ];
    for (const payload of invalidPayloads) {
      vi.stubGlobal("fetch", async () => Response.json(payload));
      let busy = false;
      const destroyWindow = vi.fn(async () => {});
      const onFailure = vi.fn();
      const ok = await runCoordinatedShutdown({
        isBusy: () => busy,
        setBusy: (next) => {
          busy = next;
        },
        stopActive: () => requestShutdownActive(BASE_URL),
        onFailure,
        onClearFailure: vi.fn(),
        destroyWindow,
        onResetModal: vi.fn(),
      });
      expect(ok).toBe(false);
      expect(destroyWindow).not.toHaveBeenCalled();
      expect(onFailure).toHaveBeenCalledTimes(1);
    }
  });

  it("clears stale credentials on termination or reset and blocks wsTicket from sending stale Bearer", async () => {
    const g = globalThis as Record<string, unknown>;
    g.__LOCKBAY_AUTH__ = Object.freeze({ token: "stale-managed-token", managedByShell: true });
    g.__LOCKBAY_EXPECTED_PARENT_PID__ = 9001;
    setRuntimeAuthToken("cached-stale-token");
    expect(readRuntimeAuthToken()).toBe("stale-managed-token");
    expect(readExpectedParentPid()).toBe(9001);

    // 守护进程终止信号必须立即失效旧凭据并阻断 wsTicket 与停机请求。
    g.__LOCKBAY_DAEMON_TERMINATED__ = true;
    expect(readRuntimeAuthToken()).toBeNull();
    expect(readExpectedParentPid()).toBeNull();

    const fetchSpy = vi.fn<typeof fetch>(async () =>
      Response.json({ ticket: "should-not-happen", expires_in_secs: 30 }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    await new Promise<void>((resolve) =>
      openAuthenticatedSocket(BASE_URL, "/ws/events", () => true, vi.fn(), resolve),
    );
    await expect(requestShutdownActive(BASE_URL)).rejects.toMatchObject({
      status: 401,
      code: "UNAUTHORIZED",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 清除终止标记并显式清旧凭据后，在托管模式拿到新一轮令牌前仍持续阻断。
    Reflect.deleteProperty(g, "__LOCKBAY_DAEMON_TERMINATED__");
    clearRuntimeAuthCredentials();
    expect(readRuntimeAuthToken()).toBeNull();
    expect(readExpectedParentPid()).toBeNull();
    await new Promise<void>((resolve) =>
      openAuthenticatedSocket(BASE_URL, "/ws/events", () => true, vi.fn(), resolve),
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // 注入新一轮有效令牌后恢复携带新 Bearer 申请 ws-ticket。
    g.__LOCKBAY_AUTH__ = Object.freeze({ token: "fresh-rotated-token", managedByShell: true });
    class FakeWs {
      static readonly OPEN = 1;
      readyState = 0;
      constructor(readonly url: string) {}
      close(): void {}
    }
    vi.stubGlobal("WebSocket", FakeWs);
    await new Promise<void>((resolve) =>
      openAuthenticatedSocket(
        BASE_URL,
        "/ws/events",
        () => true,
        () => resolve(),
        () => resolve(),
      ),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get("Authorization")).toBe("Bearer fresh-rotated-token");
  });
});
