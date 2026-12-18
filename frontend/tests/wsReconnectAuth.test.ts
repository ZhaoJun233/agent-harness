// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  clearRuntimeAuthCredentials,
  isAwaitingShellAuthToken,
  readExpectedParentPid,
  readRuntimeAuthToken,
} from "../src/services/apiErrors";
import { requestJson } from "../src/services/apiTransport";
import { createTranscriptSocket } from "../src/services/transcriptWs";
import { createEventsSocket, createTerminalSocket } from "../src/services/wsClient";

const emitMock = vi.hoisted(() => vi.fn<(event: string) => Promise<void>>(async () => {}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: emitMock,
}));

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  triggerOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  triggerClose(code: number, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const BASE_URL = "http://127.0.0.1:18420";
const OK_SCHEMA = z.object({ ok: z.boolean() });

function seedManagedAuth(token: string, parentPid: number): void {
  const g = globalThis as Record<string, unknown>;
  g.__LOCKBAY_AUTH__ = Object.freeze({ token, managedByShell: true });
  g.__LOCKBAY_EXPECTED_PARENT_PID__ = parentPid;
}

describe("managed WebSocket disconnect auth barrier and recovery (P0-B)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    emitMock.mockClear();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    Reflect.deleteProperty(globalThis, "__LOCKBAY_AUTH__");
    Reflect.deleteProperty(globalThis, "__LOCKBAY_EXPECTED_PARENT_PID__");
    Reflect.deleteProperty(globalThis, "__LOCKBAY_DAEMON_TERMINATED__");
  });

  it("clears managed credentials synchronously on events WS 1006, blocks retry until fresh token, and recovers on auth-updated", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    seedManagedAuth("old-token-1", 7331);
    const ticketAuthHeaders: Array<string | null> = [];
    const ticketPidHeaders: Array<string | null> = [];
    let restAuthHeader: string | null = null;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/api/auth/ws-ticket")) {
        ticketAuthHeaders.push(headers.get("Authorization"));
        ticketPidHeaders.push(headers.get("X-Lockbay-Parent-Pid"));
        return Response.json({
          ticket: `ticket-${ticketAuthHeaders.length}`,
          expires_in_secs: 30,
        });
      }
      restAuthHeader = headers.get("Authorization");
      return Response.json({ ok: true });
    });

    const onReconnect = vi.fn();
    const handle = createEventsSocket({
      baseUrl: BASE_URL,
      onEvent: () => {},
      onReconnect,
    });

    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(ticketAuthHeaders).toEqual(["Bearer old-token-1"]);
      expect(ticketPidHeaders).toEqual(["7331"]);
      const first = FakeWebSocket.instances[0];
      expect(first).toBeDefined();
      first?.triggerOpen();

      // 模拟 1006 异常断线：必须同步清空旧 token 与 expectedParentPid。
      first?.triggerClose(1006, "");
      expect(readRuntimeAuthToken()).toBeNull();
      expect(readExpectedParentPid()).toBeNull();
      expect(isAwaitingShellAuthToken()).toBe(true);

      // 推进 501ms 后仍绝不可携带旧凭据重试 ws-ticket 或 REST。
      await vi.advanceTimersByTimeAsync(501);
      expect(ticketAuthHeaders).toHaveLength(1);
      expect(emitMock).toHaveBeenCalledWith("lockbay://request-reverify");
      await expect(
        requestJson(BASE_URL, "/api/workspaces", { method: "GET" }, OK_SCHEMA),
      ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });

      // 桌面壳重新注入新令牌后，应立即携带新凭据恢复重连与业务请求。
      seedManagedAuth("fresh-token-2", 8442);
      window.dispatchEvent(new Event("lockbay:auth-updated"));
      await vi.advanceTimersByTimeAsync(1);

      expect(ticketAuthHeaders).toEqual(["Bearer old-token-1", "Bearer fresh-token-2"]);
      expect(ticketPidHeaders).toEqual(["7331", "8442"]);
      const second = FakeWebSocket.instances[1];
      expect(second?.url).toContain("parent_pid=8442");
      expect(second?.url).toContain("ticket=ticket-2");
      second?.triggerOpen();
      expect(onReconnect).toHaveBeenCalledTimes(1);

      const restResult = await requestJson(
        BASE_URL,
        "/api/workspaces",
        { method: "GET" },
        OK_SCHEMA,
      );
      expect(restResult).toEqual({ ok: true });
      expect(restAuthHeader).toBe("Bearer fresh-token-2");
    } finally {
      handle.dispose();
    }
  });

  it("applies the same sync clear, barrier, reverify emit, and recovery to terminal WS", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    seedManagedAuth("term-old-token", 6101);
    const ticketAuthHeaders: Array<string | null> = [];

    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      ticketAuthHeaders.push(new Headers(init?.headers).get("Authorization"));
      return Response.json({
        ticket: `term-ticket-${ticketAuthHeaders.length}`,
        expires_in_secs: 30,
      });
    });

    const opens: boolean[] = [];
    const handle = createTerminalSocket({
      baseUrl: BASE_URL,
      workspaceId: "ws-1",
      agentId: "agent-1",
      onData: () => {},
      onOpen: (isReconnect) => opens.push(isReconnect),
    });

    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(ticketAuthHeaders).toEqual(["Bearer term-old-token"]);
      FakeWebSocket.instances[0]?.triggerOpen();

      FakeWebSocket.instances[0]?.triggerClose(1006, "");
      expect(readRuntimeAuthToken()).toBeNull();
      expect(readExpectedParentPid()).toBeNull();

      await vi.advanceTimersByTimeAsync(501);
      expect(ticketAuthHeaders).toHaveLength(1);
      expect(emitMock).toHaveBeenCalledWith("lockbay://request-reverify");

      seedManagedAuth("term-new-token", 6202);
      window.dispatchEvent(new Event("lockbay-auth-ready"));
      await vi.advanceTimersByTimeAsync(1);

      expect(ticketAuthHeaders).toEqual(["Bearer term-old-token", "Bearer term-new-token"]);
      FakeWebSocket.instances[1]?.triggerOpen();
      expect(opens).toEqual([false, true]);
    } finally {
      handle.dispose();
    }
  });

  it("clears credentials and blocks retry on transcript WS without throwing outside Tauri", async () => {
    seedManagedAuth("tx-old-token", 5001);
    const ticketAuthHeaders: Array<string | null> = [];

    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      ticketAuthHeaders.push(new Headers(init?.headers).get("Authorization"));
      return Response.json({
        ticket: `tx-ticket-${ticketAuthHeaders.length}`,
        expires_in_secs: 30,
      });
    });

    const handle = createTranscriptSocket({
      baseUrl: BASE_URL,
      workspaceId: "ws-1",
      goalId: "goal-1",
      onEvent: () => {},
    });

    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(ticketAuthHeaders).toEqual(["Bearer tx-old-token"]);
      FakeWebSocket.instances[0]?.triggerOpen();

      FakeWebSocket.instances[0]?.triggerClose(1006, "");
      expect(readRuntimeAuthToken()).toBeNull();
      expect(readExpectedParentPid()).toBeNull();

      await vi.advanceTimersByTimeAsync(501);
      expect(ticketAuthHeaders).toHaveLength(1);
      expect(emitMock).not.toHaveBeenCalled();

      seedManagedAuth("tx-new-token", 5002);
      window.dispatchEvent(new Event("lockbay-auth-ready"));
      await vi.advanceTimersByTimeAsync(1);

      expect(ticketAuthHeaders).toEqual(["Bearer tx-old-token", "Bearer tx-new-token"]);
    } finally {
      handle.dispose();
    }
  });

  it("keeps blocking ws-ticket on explicit clear or terminated daemon even when auth events fire", async () => {
    seedManagedAuth("stale-token", 7331);
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      Response.json({ ticket: "unexpected", expires_in_secs: 30 }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    clearRuntimeAuthCredentials();
    const handle = createEventsSocket({
      baseUrl: BASE_URL,
      onEvent: () => {},
    });

    try {
      await vi.advanceTimersByTimeAsync(600);
      window.dispatchEvent(new Event("lockbay:auth-updated"));
      await vi.advanceTimersByTimeAsync(600);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 守护进程已终止时，即使有旧标记与事件也不允许恢复。
      const g = globalThis as Record<string, unknown>;
      g.__LOCKBAY_DAEMON_TERMINATED__ = true;
      seedManagedAuth("token-after-term", 9999);
      window.dispatchEvent(new Event("lockbay-auth-ready"));
      await vi.advanceTimersByTimeAsync(600);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      handle.dispose();
    }
  });
});
