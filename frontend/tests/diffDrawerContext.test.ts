// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RightInspectorPanel } from "../src/components/RightInspectorPanel";
import type { DiffDrawerTarget } from "../src/hooks/useWorktreeDiff";

const mockApi = vi.hoisted(() => ({
  getWorktreeDiff: vi.fn(),
  getTaskLog: vi.fn(),
  mergeWorktree: vi.fn(),
  removeWorktree: vi.fn(),
}));

vi.mock("../src/services/apiClient", async (load) => ({
  ...(await load<object>()),
  createApiClient: () => mockApi,
}));

const sampleDiff = `diff --git a/src/app.ts b/src/app.ts
new file mode 100644
--- /dev/null
+++ b/src/app.ts
@@ -0,0 +1,2 @@
+export const ok = true;
+export const version = 2;
`;

describe("diffDrawerContext", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockApi.getWorktreeDiff.mockResolvedValue({
      worktree_id: "wt-1",
      base_commit: "abc1234567",
      diff: sampleDiff,
      files: [{ path: "src/app.ts", status: "added", additions: 2, deletions: 0 }],
    });
    mockApi.getTaskLog.mockResolvedValue({
      task_id: "t-1",
      log: "2026-11-28 ERROR non-fatal auth warning",
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders targetBranch, A/M/D/R badge, stats, task badge, and log error indicator", async () => {
    const target: DiffDrawerTarget = {
      key: "task:t-1",
      worktreeId: "wt-1",
      taskId: "t-1",
      agentId: "agent-1",
      taskStatus: "COMPLETED",
      title: "任务审查 · 重构头部",
    };

    await act(async () =>
      root.render(
        createElement(RightInspectorPanel, {
          open: true,
          width: 480,
          activeTab: "diff",
          workspaceId: "ws-demo",
          target,
          targetBranch: "feature/ui-v2",
          aliases: { "agent-1": "前端助手" },
          onChangeWidth: () => {},
          onChangeTab: () => {},
          onClose: () => {},
          onMutated: async () => {},
        }),
      ),
    );

    expect(container.textContent).toContain("前端助手 (agent-1)");
    expect(container.textContent).toContain("已完成");
    expect(container.textContent).toContain("将合并至当前分支：feature/ui-v2（1 文件，+2 -0）");
    expect(container.textContent).toContain("src/app.ts");
    expect(container.querySelector('[aria-label="日志含警告"]')).not.toBeNull();
    expect(container.querySelector("aside")?.textContent).toContain("A");
  });
});
