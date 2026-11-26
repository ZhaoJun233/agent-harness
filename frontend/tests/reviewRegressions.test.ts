import { describe, expect, it } from "vitest";
import { replayEventsOnSnapshot } from "../src/hooks/snapshotSync";
import { shouldRunBootstrapProbe, validateHealthOwnership } from "../src/hooks/useHealthBootstrap";
import { ApiError, createApiClient } from "../src/services/apiClient";
import type { ApprovalRequest, TaskSpec, WsEvent } from "../src/types/protocol";

function makeTask(id: string): TaskSpec {
  return {
    task_id: id,
    title: `Task ${id}`,
    prompt: "run",
    verify_cmd: null,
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
      await expect(api.stopOrchestrator(20)).rejects.toMatchObject({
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
    const events: WsEvent[] = [
      { type: "approval_required", payload: makeApproval("req-1") },
      { type: "task_updated", payload: makeTask("t-live") },
    ];
    const merged = replayEventsOnSnapshot(
      { tasks: [makeTask("t-old")], agents: [], approvals: [] },
      events,
    );
    expect(merged.approvals.map((a) => a.request_id)).toEqual(["req-1"]);
    expect(merged.tasks.map((t) => t.task_id)).toEqual(["t-old", "t-live"]);
  });

  it("S15: rejects mismatched parent_pid and stops probing on sidecar_failed", () => {
    expect(shouldRunBootstrapProbe("sidecar_failed", 0)).toBe(false);
    const health = {
      status: "ok" as const,
      app: "agent-harness" as const,
      workspace: {
        repo_root: "/repo",
        branch: "main",
        head_commit: "abc",
        is_git_repo: true,
        recent_workspaces: [],
      },
      active_agents: 0,
      parent_pid: 1111,
    };
    expect(validateHealthOwnership(health, 1111)).toBeNull();
    expect(validateHealthOwnership(health, 2222)).not.toBeNull();
    expect(validateHealthOwnership(health, null)).toBeNull();
  });
});
