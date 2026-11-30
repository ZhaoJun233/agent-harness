import { describe, expect, it } from "vitest";
import { shouldRunBootstrapProbe } from "../src/hooks/useHealthBootstrap";
import {
  buildVisibleSlots,
  computeMinPaneCount,
  upsertTask,
} from "../src/hooks/useWorkbenchLayout";
import { decideDrawerSyncAction } from "../src/hooks/useWorktreeDiff";
import type { AgentSlotState, TaskSpec } from "../src/types/protocol";
import { StartOrchestratorRequestSchema } from "../src/types/requests";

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

function makeSlot(id: string, status: AgentSlotState["status"]): AgentSlotState {
  return {
    agent_id: id,
    status,
    pid: null,
    current_task_id: null,
    preset_id: "shell",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  };
}

describe("stateTransitions", () => {
  it("stops health bootstrap probing on port_conflict and ready", () => {
    expect(shouldRunBootstrapProbe("connecting", 0)).toBe(true);
    expect(shouldRunBootstrapProbe("port_conflict", 0)).toBe(false);
    expect(shouldRunBootstrapProbe("ready", 1)).toBe(false);
  });

  it("preserves feedback and actionBusy when worktree or task transitions on same target", () => {
    const s = (key: string | null, worktreeId: string | null, taskId: string | null = null) => ({
      key,
      worktreeId,
      taskId,
    });
    expect(decideDrawerSyncAction(s("task:t1", "wt-1"), s(null, null))).toBe("reset");
    expect(decideDrawerSyncAction(s(null, null), s("task:t1", "wt-1"))).toBe("load_new");
    expect(decideDrawerSyncAction(s("task:t1", "wt-1", "t1"), s("task:t1", null, "t1"))).toBe(
      "clear_worktree",
    );
    expect(decideDrawerSyncAction(s("task:t1", null, "t1"), s("task:t1", "wt-2", "t1"))).toBe(
      "reload_worktree",
    );
    expect(decideDrawerSyncAction(s("agent:a1", "wt-1", "t1"), s("agent:a1", "wt-1", null))).toBe(
      "clear_task",
    );
    expect(decideDrawerSyncAction(s("agent:a1", null, null), s("agent:a1", null, "t2"))).toBe(
      "reload_worktree",
    );
    expect(decideDrawerSyncAction(s("task:t1", "wt-1", "t1"), s("task:t1", "wt-1", "t1"))).toBe(
      "noop",
    );
    expect(StartOrchestratorRequestSchema.safeParse({ preset_id: "shell" }).success).toBe(false);
  });

  it("appends unseen tasks in ASC order and computes visible slots", () => {
    const list = upsertTask([makeTask("t1")], makeTask("t2"));
    expect(list.map((t) => t.task_id)).toEqual(["t1", "t2"]);

    const agents = [makeSlot("agent-1", "IDLE"), makeSlot("agent-3", "RUNNING")];
    expect(computeMinPaneCount(agents)).toBe(3);
    expect(buildVisibleSlots(agents, 1, "shell").map((s) => s.agent_id)).toEqual([
      "agent-1",
      "agent-3",
    ]);
  });
});
