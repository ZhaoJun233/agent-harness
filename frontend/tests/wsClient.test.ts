import { afterEach, describe, expect, it, vi } from "vitest";
import { createTerminalSocket } from "../src/services/wsClient";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
  }

  triggerOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerClose(code: number, reason = ""): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

describe("wsClient", () => {
  const originalWs = globalThis.WebSocket;

  afterEach(() => {
    MockWebSocket.instances = [];
    globalThis.WebSocket = originalWs;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("retires a closed workspace and ignores late callbacks from that socket", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const ticket = vi.fn(async () => Response.json({ ticket: "once", expires_in_secs: 30 }));
    vi.stubGlobal("fetch", ticket);
    const onData = vi.fn();
    const handle = createTerminalSocket({ workspaceId: "ws-alpha", agentId: "agent-1", onData });
    await vi.advanceTimersByTimeAsync(0);
    const first = MockWebSocket.instances[0];
    expect(first).toBeDefined();
    first?.triggerOpen();
    first?.triggerClose(1000, "Workspace closed");
    first?.onmessage?.({ data: "stale" });
    first?.triggerClose(1006);
    await vi.advanceTimersByTimeAsync(6000);
    expect(onData).not.toHaveBeenCalled();
    expect(ticket).toHaveBeenCalledTimes(1);
    handle.dispose();
  });

  it("never falls back to a ticketless socket on 401", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const fetchTicket = vi.fn(async () =>
      Response.json({ code: "UNAUTHORIZED", message: "missing" }, { status: 401 }),
    );
    vi.stubGlobal("fetch", fetchTicket);
    const handle = createTerminalSocket({
      workspaceId: "ws-alpha",
      agentId: "agent-1",
      baseUrl: "http://127.0.0.1:18420",
      onData: () => {},
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    expect(MockWebSocket.instances).toHaveLength(0);
    handle.dispose();
  });

  it("defers close on CONNECTING dispose, stops on 1008, and tracks reconnects", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    vi.stubGlobal("fetch", async () => Response.json({ ticket: "once", expires_in_secs: 30 }));

    const opens: boolean[] = [];
    const statuses: string[] = [];
    const handle1 = createTerminalSocket({
      workspaceId: "ws-alpha",
      agentId: "agent-1",
      baseUrl: "http://127.0.0.1:18420",
      onData: () => {},
      onStatusChange: (st) => statuses.push(st),
      onOpen: (isReconnect) => opens.push(isReconnect),
    });

    await vi.advanceTimersByTimeAsync(0);
    const first = MockWebSocket.instances[0];
    expect(first).toBeDefined();
    expect(first?.url).toBe("ws://127.0.0.1:18420/ws/terminal/ws-alpha/agent-1?ticket=once");
    handle1.dispose();
    expect(first?.closed).toBe(false);
    first?.triggerOpen();
    expect(first?.closed).toBe(true);
    expect(opens).toEqual([]);

    const handle2 = createTerminalSocket({
      workspaceId: "ws-alpha",
      agentId: "agent-2",
      baseUrl: "http://127.0.0.1:18420",
      onData: () => {},
      onStatusChange: (st) => statuses.push(st),
      onOpen: (isReconnect) => opens.push(isReconnect),
    });
    await vi.advanceTimersByTimeAsync(0);
    const sock2 = MockWebSocket.instances[1];
    sock2?.triggerOpen();
    handle2.sendResize(0, 24);
    handle2.sendResize(Number.NaN, 24);
    handle2.sendResize(90, 28);
    expect(sock2?.sent).toEqual([
      JSON.stringify({ type: "resize", cols: 1, rows: 24 }),
      JSON.stringify({ type: "resize", cols: 90, rows: 28 }),
    ]);

    sock2?.triggerClose(1006);
    await vi.advanceTimersByTimeAsync(600);
    const sock3 = MockWebSocket.instances[2];
    sock3?.triggerOpen();
    expect(opens).toEqual([false, true]);

    sock3?.triggerClose(1008);
    vi.advanceTimersByTime(5000);
    expect(MockWebSocket.instances).toHaveLength(3);
    expect(statuses[statuses.length - 1]).toBe("closed");
    handle2.dispose();
  });
});
