// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineRenameInput, isImeComposingKeyEvent } from "../src/components/InlineRenameInput";
import { WorkspaceSidebar } from "../src/components/WorkspaceSidebar";
import {
  formatAgentWithId,
  normalizeAliasInput,
  resolveAgentDisplayName,
  useAgentAliases,
} from "../src/hooks/useAgentAliases";
import { useLayoutPreferences } from "../src/hooks/useLayoutPreferences";
import { type RenameTarget, useWorkbenchSessionPrefs } from "../src/hooks/useWorkbenchSessionPrefs";
import type { AgentSlotState, WorkspaceInfo } from "../src/types/protocol";

const slots: readonly AgentSlotState[] = [
  {
    agent_id: "agent-1",
    status: "RUNNING",
    pid: 1001,
    current_task_id: null,
    preset_id: "codex",
    worktree_id: "wt-1",
    worktree_path: null,
    last_error: null,
  },
  {
    agent_id: "agent-2",
    status: "IDLE",
    pid: null,
    current_task_id: null,
    preset_id: "claude",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  },
];

const workspace: WorkspaceInfo = {
  workspace_id: "ws-repo-a",
  repo_root: "E:/repo-a",
  branch: "main",
  head_commit: "1234567",
  is_git_repo: true,
  recent_workspaces: ["E:/repo-a", "E:/repo-b"],
};

let aliasHook: ReturnType<typeof useAgentAliases>;
function AliasProbe({ repo }: { readonly repo: string | null }) {
  aliasHook = useAgentAliases(repo);
  return null;
}

function SidebarHarness({
  onBrowseFiles,
}: {
  readonly onBrowseFiles: (workspaceId: string, slot: AgentSlotState) => void;
}) {
  const layout = useLayoutPreferences();
  const { aliases, aliasesByRepo, setAlias, clearAlias } = useAgentAliases(workspace.repo_root);
  return createElement(WorkspaceSidebar, {
    layout,
    workspaceOrder: [workspace.workspace_id],
    workspacesById: {
      [workspace.workspace_id]: {
        summary: {
          workspace_id: workspace.workspace_id,
          repo_root: workspace.repo_root,
          branch: workspace.branch,
          head_commit: workspace.head_commit,
          is_git_repo: workspace.is_git_repo,
          active_agents: 1,
          orchestrator_running: false,
          pending_approvals: 0,
        },
        info: workspace,
        tasks: [],
        agents: slots,
        orchestratorRunning: false,
        autoFixEnabled: true,
        approvals: [],
        loaded: true,
      },
    },
    activeWorkspaceId: workspace.workspace_id,
    recentWorkspaces: workspace.recent_workspaces,
    defaultPreset: "shell",
    slots,
    tasks: [],
    aliases,
    aliasesByRepo,
    focusedAgentId: "agent-1",
    renamingAgentId: null,
    busyKeys: new Set<string>(),
    presetReady: true,
    openingWorkspace: false,
    onFocusWorkspace: () => {},
    onCloseWorkspace: () => {},
    onOpenWorkspace: () => {},
    onOpenPicker: () => {},
    onFocusAgent: () => {},
    onStartRename: () => {},
    onCommitRename: (id, name, targetRepo) => setAlias(id, name, targetRepo),
    onCancelRename: () => {},
    onResetAlias: clearAlias,
    onBrowseFiles,
    onInspectDiff: () => {},
    onStartAgent: () => {},
    onKillAgent: () => {},
    onNewTask: () => {},
    onDeleteTask: () => {},
    onRetryTask: () => {},
    onInspectTask: () => {},
  });
}

let prefsHook: ReturnType<typeof useWorkbenchSessionPrefs>;
function PrefsProbe() {
  prefsHook = useWorkbenchSessionPrefs([], workspace.workspace_id);
  return null;
}

describe("agentRenameAndSidebarTree", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("isolates custom aliases by repo_root, caps at 32 chars, and resets on empty", async () => {
    expect(normalizeAliasInput("  前端重构助手  ")).toBe("前端重构助手");
    expect(normalizeAliasInput("a".repeat(50))).toHaveLength(32);

    await act(async () => root.render(createElement(AliasProbe, { repo: "E:/repo-a" })));
    await act(async () => aliasHook.setAlias("agent-1", "前端重构"));
    expect(resolveAgentDisplayName("agent-1", aliasHook.aliases)).toBe("前端重构");
    expect(formatAgentWithId("agent-1", aliasHook.aliases)).toBe("前端重构 (agent-1)");

    await act(async () => root.render(createElement(AliasProbe, { repo: "E:/repo-b" })));
    expect(resolveAgentDisplayName("agent-1", aliasHook.aliases)).toBe("agent-1");

    await act(async () => root.render(createElement(AliasProbe, { repo: "E:/repo-a" })));
    expect(resolveAgentDisplayName("agent-1", aliasHook.aliases)).toBe("前端重构");
    await act(async () => aliasHook.clearAlias("agent-1"));
    expect(resolveAgentDisplayName("agent-1", aliasHook.aliases)).toBe("agent-1");
  });

  it("blocks Enter submission during CJK IME composition (isComposing / keyCode 229)", async () => {
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: true } }, false)).toBe(true);
    expect(isImeComposingKeyEvent({ keyCode: 229 }, false)).toBe(true);
    expect(isImeComposingKeyEvent({ keyCode: 13 }, true)).toBe(true);
    expect(
      isImeComposingKeyEvent({ keyCode: 13, nativeEvent: { isComposing: false } }, false),
    ).toBe(false);

    const onCommit = vi.fn();
    const onCancel = vi.fn();
    await act(async () =>
      root.render(
        createElement(InlineRenameInput, {
          initialValue: "agent-1",
          onCommit,
          onCancel,
        }),
      ),
    );
    const input = container.querySelector("input");
    expect(input).not.toBeNull();

    await act(async () => {
      input?.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      input?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }),
      );
    });
    expect(onCommit).not.toHaveBeenCalled();

    await act(async () => {
      input?.dispatchEvent(new Event("compositionend", { bubbles: true }));
      input?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }),
      );
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("expands agent rows, expands recent workspaces, filters nodes, and triggers context menu", async () => {
    const onBrowseFiles = vi.fn();
    await act(async () => root.render(createElement(SidebarHarness, { onBrowseFiles })));

    const expandAgent1 = container.querySelector('button[aria-label="展开 agent-1"]');
    expect(expandAgent1).not.toBeNull();
    await act(async () => {
      expandAgent1?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.textContent).toContain("harness/wt-1");

    const recentBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("最近工作区"),
    );
    await act(async () => {
      recentBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.textContent).toContain("repo-b");

    const moreBtn = container.querySelector('button[aria-label="agent-1 更多操作"]');
    await act(async () => {
      moreBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const browseItem = Array.from(container.querySelectorAll('button[role="menuitem"]')).find((b) =>
      b.textContent?.includes("浏览工作区文件"),
    );
    expect(browseItem).toBeDefined();
    await act(async () => {
      browseItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onBrowseFiles).toHaveBeenCalledWith(
      "ws-repo-a",
      expect.objectContaining({ agent_id: "agent-1" }),
    );
  });

  it("activates inline rename on only one surface at a time to prevent blur focus theft", async () => {
    await act(async () => root.render(createElement(PrefsProbe)));
    expect(prefsHook.renameTarget).toBeNull();

    await act(async () => prefsHook.startRename("agent-1", "sidebar"));
    const target: RenameTarget | null = prefsHook.renameTarget;
    expect(target).toEqual({ agentId: "agent-1", surface: "sidebar" });
    expect(target?.surface === "terminal").toBe(false);

    await act(async () => prefsHook.startRename("agent-2", "terminal"));
    expect(prefsHook.renameTarget).toEqual({ agentId: "agent-2", surface: "terminal" });

    await act(async () => prefsHook.cancelRename());
    expect(prefsHook.renameTarget).toBeNull();
  });
});
