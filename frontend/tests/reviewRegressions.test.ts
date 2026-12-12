import { describe, expect, it, vi } from "vitest";
import { createSnapshotCoordinator, replayEventsOnSnapshot } from "../src/hooks/snapshotSync";
import { shouldRunBootstrapProbe, validateHealthOwnership } from "../src/hooks/useHealthBootstrap";
import { ApiError, createApiClient } from "../src/services/apiClient";
import { createEventsSocket } from "../src/services/wsClient";
import type {
  AgentSlotState,
  ApprovalRequest,
  ScopedWsEvent,
  TaskSpec,
} from "../src/types/protocol";

function makeTask(id: string): TaskSpec {
  return {
    task_id: id,
    title: `Task ${id}`,
    prompt: "run",
    verify_cmd: null,
    design_assets: null,
    status: "PENDING",
    depends_on: [],
    assigned_agent_id: null,
    worktree_id: null,
    worktree_path: null,
    base_commit: null,
    snapshot_commit: null,
    attempt_count: 0,
    summary_result: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

function makeApproval(id: string): ApprovalRequest {
  return {
    request_id: id,
    agent_id: "agent-1",
    task_id: "t1",
    action_type: "shell",
    command: "git push origin main",
    cwd: "/repo",
    reason: "push",
    approved: null,
    allow_task_similar: false,
    created_at: "2026-01-01T00:00:00Z",
  };
}

function makeSlot(id: string, status: AgentSlotState["status"]): AgentSlotState {
  return {
    agent_id: id,
    status,
    pid: null,
    current_task_id: null,
    preset_id: "claude",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  };
}

describe("reviewRegressions", () => {
  it("S12: aborts stalled response body reads on timeout or external abort", async () => {
    const stalledFetch: typeof fetch = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      } as Response);
    const origFetch = globalThis.fetch;
    globalThis.fetch = stalledFetch;
    try {
      const api = createApiClient("http://127.0.0.1:18420");
      await expect(api.stopOrchestrator("ws-1", 20)).rejects.toMatchObject({
        name: "ApiError",
        code: "NETWORK_ERROR",
      });

      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 15);
      await expect(api.checkHealth(ctrl.signal)).rejects.toBeInstanceOf(ApiError);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("S13: replays in-flight WS events on top of slower REST snapshot", () => {
    const events: ScopedWsEvent[] = [
      { type: "approval_required", workspace_id: "ws-1", payload: makeApproval("req-1") },
      { type: "task_updated", workspace_id: "ws-1", payload: makeTask("t-live") },
    ];
    const merged = replayEventsOnSnapshot(
      { tasks: [makeTask("t-old")], agents: [], approvals: [] },
      events,
    );
    expect(merged.approvals.map((a) => a.request_id)).toEqual(["req-1"]);
    expect(merged.tasks.map((t) => t.task_id)).toEqual(["t-old", "t-live"]);
  });

  it("S15: rejects mismatched parent_pid and stops probing on sidecar_failed", () => {
    expect(shouldRunBootstrapProbe("daemon_failed", 0)).toBe(false);
    const health = {
      status: "ok" as const,
      app: "lockbay" as const,
      workspaces_count: 1,
      total_active_agents: 0,
      active_workspace_id: "ws-1",
      active_workspace: {
        workspace_id: "ws-1",
        repo_root: "/repo",
        branch: "main",
        head_commit: "abc",
        is_git_repo: true,
        recent_workspaces: [],
      },
      parent_pid: 1111,
    };
    expect(validateHealthOwnership(health, 1111)).toBeNull();
    expect(validateHealthOwnership(health, 2222)).not.toBeNull();
    expect(validateHealthOwnership(health, null)).toBeNull();
  });

  it("S13: isolates concurrent slot snapshots so out-of-order responses never regress state", () => {
    const coordinator = createSnapshotCoordinator();
    const ticket1 = coordinator.beginAgentSync();
    const ticket2 = coordinator.beginAgentSync();
    coordinator.recordEvent({
      type: "agent_status",
      workspace_id: "ws-1",
      payload: makeSlot("agent-1", "RUNNING"),
    });
    const secondApplied = coordinator.finishAgentSync(ticket2, [
      makeSlot("agent-1", "IDLE"),
      makeSlot("agent-2", "FAILED"),
    ]);
    expect(secondApplied?.map((s) => `${s.agent_id}:${s.status}`)).toEqual([
      "agent-1:RUNNING",
      "agent-2:FAILED",
    ]);
    const staleFirst = coordinator.finishAgentSync(ticket1, [
      makeSlot("agent-1", "FAILED"),
      makeSlot("agent-2", "IDLE"),
    ]);
    expect(staleFirst).toBeNull();
  });

  it("S15: injects X-Lockbay-Parent-Pid header and WS query param when desktop PID is set", async () => {
    const host = globalThis as unknown as { __LOCKBAY_EXPECTED_PARENT_PID__?: number };
    const origFetch = globalThis.fetch;
    const origWs = globalThis.WebSocket;
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const openedUrls: string[] = [];
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: ((e: CloseEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        openedUrls.push(url);
      }
      close(): void {}
      send(): void {}
    }
    host.__LOCKBAY_EXPECTED_PARENT_PID__ = 43210;
    globalThis.fetch = fetchMock;
    globalThis.WebSocket = FakeWs as unknown as typeof WebSocket;
    try {
      const api = createApiClient("http://127.0.0.1:18420");
      await api.listTasks("ws-1");
      const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
      expect(headers.get("X-Lockbay-Parent-Pid")).toBe("43210");
      fetchMock.mockResolvedValueOnce(Response.json({ ticket: "once", expires_in_secs: 30 }));
      const sock = createEventsSocket({ baseUrl: "http://127.0.0.1:18420", onEvent: () => {} });
      await vi.waitFor(() => expect(openedUrls).toHaveLength(1));
      sock.dispose();
      expect(openedUrls[0]).toBe("ws://127.0.0.1:18420/ws/events?parent_pid=43210&ticket=once");
    } finally {
      delete host.__LOCKBAY_EXPECTED_PARENT_PID__;
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWs;
    }
  });

  it("R4: late prior-epoch agent sync (resolved or failed) never drops current-epoch WS updates", () => {
    const coordinator = createSnapshotCoordinator();
    const staleOk = coordinator.beginAgentSync();
    const staleErr = coordinator.beginAgentSync();
    coordinator.beginRefresh();
    const current = coordinator.beginAgentSync();
    const idleSlot = makeSlot("agent-1", "IDLE");
    coordinator.recordEvent({
      type: "agent_status",
      workspace_id: "ws-1",
      payload: makeSlot("agent-1", "RUNNING"),
    });
    expect(coordinator.finishAgentSync(staleOk, [idleSlot])).toBeNull();
    expect(coordinator.finishAgentSync(staleErr, null)).toBeNull();
    expect(coordinator.finishAgentSync(current, [idleSlot])?.[0]?.status).toBe("RUNNING");
  });
});
