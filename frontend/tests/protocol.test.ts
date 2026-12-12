import { describe, expect, it } from "vitest";
import {
  AgentStatusSchema,
  ApprovalRequestSchema,
  DesignAssetsSchema,
  ErrorCodeSchema,
  NonBlankStrSchema,
  RiskLevelSchema,
  SafeIdSchema,
  TaskStatusSchema,
  TerminalClientFrameSchema,
  WsEventSchema,
} from "../src/types/protocol";
import {
  CreateTaskRequestSchema,
  HealthResponseSchema,
  StartAgentRequestSchema,
  StartOrchestratorRequestSchema,
} from "../src/types/requests";

describe("protocol schemas", () => {
  it.each([".lockbay", ".harness"])("accepts only confined %s design links", (root) => {
    const note = `${root}/design-notes/dn-abcdef123456.md`;
    const screenshot = `${root}/design-captures/cap-123456abcdef.png`;
    expect(DesignAssetsSchema.safeParse({ note, screenshot }).success).toBe(true);
    expect(DesignAssetsSchema.safeParse({ note: `../${note}`, screenshot }).success).toBe(false);
    expect(DesignAssetsSchema.safeParse({ note, screenshot: `${screenshot}:stream` }).success).toBe(
      false,
    );
  });

  it("rejects unknown or cross-domain wire states", () => {
    expect(AgentStatusSchema.safeParse("PENDING").success).toBe(false);
    expect(TaskStatusSchema.safeParse("IDLE").success).toBe(false);
    expect(RiskLevelSchema.safeParse("ALLOW").success).toBe(false);
    expect(ErrorCodeSchema.safeParse("PORT_CONFLICT").success).toBe(false);
  });

  it("validates HealthResponse fingerprint", () => {
    const valid = HealthResponseSchema.safeParse({
      status: "ok",
      app: "lockbay",
      workspaces_count: 1,
      total_active_agents: 0,
      active_workspace_id: "ws-repo1",
      active_workspace: {
        workspace_id: "ws-repo1",
        repo_root: "E:/repo",
        branch: "main",
        head_commit: "abc1234",
        is_git_repo: true,
        recent_workspaces: ["E:/repo"],
      },
      parent_pid: null,
    });
    expect(valid.success).toBe(true);

    const missingParentPid = HealthResponseSchema.safeParse({
      status: "ok",
      app: "lockbay",
      workspaces_count: 1,
      total_active_agents: 0,
      active_workspace_id: "ws-repo1",
      active_workspace: {
        workspace_id: "ws-repo1",
        repo_root: "E:/repo",
        branch: "main",
        head_commit: "abc1234",
        is_git_repo: true,
        recent_workspaces: ["E:/repo"],
      },
    });
    expect(missingParentPid.success).toBe(false);

    const wrongApp = HealthResponseSchema.safeParse({
      status: "ok",
      app: "other-service",
      workspaces_count: 0,
      total_active_agents: 0,
      active_workspace_id: null,
      active_workspace: null,
      parent_pid: null,
    });
    expect(wrongApp.success).toBe(false);
  });

  it("validates all 7 WsEvent discriminated union variants", () => {
    const events = [
      {
        type: "agent_status",
        workspace_id: "ws-repo1",
        payload: {
          agent_id: "agent-1",
          status: "RUNNING",
          pid: 1234,
          current_task_id: "task-1",
          preset_id: "shell",
          worktree_id: "task-1",
          worktree_path: "E:/repo/.harness/worktrees/task-1",
          last_error: null,
        },
      },
      {
        type: "task_updated",
        workspace_id: "ws-repo1",
        payload: {
          task_id: "task-1",
          title: "Fix bug",
          prompt: "Fix it",
          verify_cmd: "pytest",
          design_assets: null,
          depends_on: [],
          status: "PENDING",
          assigned_agent_id: null,
          worktree_id: null,
          worktree_path: null,
          base_commit: null,
          snapshot_commit: null,
          attempt_count: 0,
          summary_result: null,
          created_at: "2026-11-26T00:00:00Z",
          updated_at: "2026-11-26T00:00:00Z",
        },
      },
      { type: "task_deleted", workspace_id: "ws-repo1", payload: { task_id: "task-1" } },
      {
        type: "approval_required",
        workspace_id: "ws-repo1",
        payload: {
          request_id: "req-1",
          agent_id: "agent-1",
          task_id: null,
          action_type: "git_push",
          command: "git push origin main",
          cwd: "E:/repo",
          reason: "Remote push requires confirmation",
          approved: null,
          allow_task_similar: false,
          created_at: "2026-11-26T00:00:00Z",
        },
      },
      {
        type: "approval_resolved",
        workspace_id: "ws-repo1",
        payload: {
          request_id: "req-1",
          agent_id: "agent-1",
          task_id: "task-1",
          action_type: "git_push",
          command: "git push origin main",
          cwd: "E:/repo",
          reason: "Remote push requires confirmation",
          approved: true,
          allow_task_similar: true,
          created_at: "2026-11-26T00:00:00Z",
        },
      },
      {
        type: "workspace_changed",
        workspace_id: "ws-repo2",
        payload: {
          workspace_id: "ws-repo2",
          repo_root: "E:/repo2",
          branch: "main",
          head_commit: "def5678",
          is_git_repo: true,
          recent_workspaces: ["E:/repo2", "E:/repo"],
        },
      },
      {
        type: "workspaces_changed",
        payload: {
          revision: 1,
          workspaces: [
            {
              workspace_id: "ws-repo2",
              repo_root: "E:/repo2",
              branch: "main",
              head_commit: "def5678",
              is_git_repo: true,
              active_agents: 0,
              orchestrator_running: false,
              pending_approvals: 0,
            },
          ],
          active_workspace_id: "ws-repo2",
          recent_workspaces: ["E:/repo2", "E:/repo"],
        },
      },
    ];

    for (const evt of events) {
      expect(WsEventSchema.safeParse(evt).success).toBe(true);
    }
    const missingSnapshot = WsEventSchema.safeParse({
      ...events[1],
      payload: {
        ...(events[1] as { payload: Record<string, unknown> }).payload,
        snapshot_commit: undefined,
      },
    });
    expect(missingSnapshot.success).toBe(false);
  });

  it("validates TerminalClientFrame bounds and ApprovalRequest nullable fields", () => {
    expect(TerminalClientFrameSchema.safeParse({ type: "input", data: "ls\r" }).success).toBe(true);
    expect(
      TerminalClientFrameSchema.safeParse({ type: "resize", cols: 120, rows: 40 }).success,
    ).toBe(true);
    expect(TerminalClientFrameSchema.safeParse({ type: "resize", cols: 0, rows: 40 }).success).toBe(
      false,
    );
    expect(
      ApprovalRequestSchema.safeParse({
        request_id: "r1",
        agent_id: "agent-1",
        task_id: null,
        action_type: "outside_workspace",
        command: "ls ..",
        cwd: "E:/repo",
        reason: "outside",
        approved: null,
        allow_task_similar: false,
        created_at: "2026-11-26T00:00:00Z",
      }).success,
    ).toBe(true);
  });

  it("enforces backend-equivalent request validators for custom_cmd, agent_ids, and NonBlankStr", () => {
    expect(NonBlankStrSchema.safeParse("   ").success).toBe(false);
    expect(SafeIdSchema.safeParse("agent-1").success).toBe(true);
    expect(SafeIdSchema.safeParse("../bad").success).toBe(false);

    expect(CreateTaskRequestSchema.safeParse({ title: "  ", prompt: "ok" }).success).toBe(false);
    expect(
      StartAgentRequestSchema.safeParse({ preset_id: "shell", custom_cmd: "echo hi" }).success,
    ).toBe(false);
    expect(
      StartAgentRequestSchema.safeParse({ preset_id: "custom", custom_cmd: "  " }).success,
    ).toBe(false);
    expect(
      StartAgentRequestSchema.safeParse({ preset_id: "custom", custom_cmd: "python -i" }).success,
    ).toBe(true);
    expect(
      StartOrchestratorRequestSchema.safeParse({
        agent_ids: ["agent-1", "agent-1"],
        preset_id: "shell",
      }).success,
    ).toBe(false);
  });
});
