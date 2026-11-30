// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalModal } from "../src/components/ApprovalModal";
import { PencilIcon, SunIcon } from "../src/components/Icons";
import { StartupGuard } from "../src/components/StartupGuard";
import { StatusDot } from "../src/components/StatusDot";
import type { AgentStatus, TaskSpec, TaskStatus } from "../src/types/protocol";
import { AGENT_STATUS_META, classifyTaskSummary, TASK_STATUS_META } from "../src/types/statusMeta";

function makeTask(overrides: Partial<TaskSpec>): TaskSpec {
  return {
    task_id: "task-12345678",
    title: "Demo",
    prompt: "Do work",
    verify_cmd: null,
    design_assets: null,
    depends_on: [],
    status: "COMPLETED",
    assigned_agent_id: "agent-1",
    worktree_id: null,
    worktree_path: null,
    base_commit: null,
    snapshot_commit: null,
    attempt_count: 1,
    summary_result: null,
    created_at: "2026-11-28T00:00:00Z",
    updated_at: "2026-11-28T00:00:00Z",
    ...overrides,
  };
}

describe("statusAndCard", () => {
  it("covers all TaskStatus and AgentStatus entries with unified terminology", () => {
    const taskKeys: TaskStatus[] = [
      "PENDING",
      "RUNNING",
      "WAITING_APPROVAL",
      "VERIFYING",
      "COMPLETED",
      "FAILED",
    ];
    const agentKeys: AgentStatus[] = [
      "IDLE",
      "RUNNING",
      "WAITING_APPROVAL",
      "VERIFYING",
      "STOPPED",
      "FAILED",
    ];
    for (const key of taskKeys) expect(TASK_STATUS_META[key].label.length).toBeGreaterThan(0);
    for (const key of agentKeys) expect(AGENT_STATUS_META[key].label.length).toBeGreaterThan(0);
    expect(TASK_STATUS_META.RUNNING.label).toBe(AGENT_STATUS_META.RUNNING.label);
  });

  it("folds non-fatal ERROR stderr on COMPLETED tasks only (D5)", () => {
    const completedNoise = makeTask({
      status: "COMPLETED",
      summary_result: "ERROR codex_login::auth::manager: Failed to refresh token 401",
    });
    expect(classifyTaskSummary(completedNoise)?.kind).toBe("stderr_warning");

    const failedNoise = makeTask({
      status: "FAILED",
      summary_result: "ERROR codex_login::auth::manager: 401",
    });
    expect(classifyTaskSummary(failedNoise)?.kind).toBe("normal");
  });

  it("renders StatusDot, Icons, timeout StartupGuard, and aliased ApprovalModal", () => {
    const dotHtml = renderToStaticMarkup(
      createElement(StatusDot, { tone: "running", pulse: true, label: "运行中" }),
    );
    expect(dotHtml).toContain('aria-label="运行中"');

    const iconHtml = renderToStaticMarkup(
      createElement("div", null, createElement(SunIcon), createElement(PencilIcon)),
    );
    expect(iconHtml).toContain("<svg");

    const timeoutGuardHtml = renderToStaticMarkup(
      createElement(StartupGuard, {
        phase: "connecting",
        attempt: 6,
        message: "正在连接...",
        apiBaseUrl: "http://127.0.0.1:18420",
        onRetry: () => {},
        onExit: () => {},
      }),
    );
    expect(timeoutGuardHtml).toContain("复制诊断");
    expect(timeoutGuardHtml).toContain("退出应用");

    const approvalHtml = renderToStaticMarkup(
      createElement(ApprovalModal, {
        queue: [
          {
            request_id: "req-1",
            agent_id: "agent-1",
            task_id: "t1",
            action_type: "shell",
            command: "rm -rf build",
            cwd: "/repo",
            reason: "clean",
            approved: null,
            allow_task_similar: false,
            created_at: "2026-11-28T00:00:00Z",
          },
        ],
        busy: false,
        agentAliases: { "agent-1": "前端重构助手" },
        onResolve: async () => {},
      }),
    );
    expect(approvalHtml).toContain("前端重构助手 (agent-1)");
  });
});
