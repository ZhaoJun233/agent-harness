// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalModal } from "../src/components/ApprovalModal";
import { BackgroundApprovalBanner } from "../src/components/BackgroundApprovalBanner";
import { CloseConfirmModal } from "../src/components/CloseConfirmModal";
import { TerminalWorkspace } from "../src/components/TerminalWorkspace";
import { WorkspaceSidebar } from "../src/components/WorkspaceSidebar";
import { createWorkspaceSyncRegistry } from "../src/hooks/snapshotSync";
import { useAgentAliases } from "../src/hooks/useAgentAliases";
import { computeEffectiveActiveWorkspaces } from "../src/hooks/useCloseGuard";
import { useLayoutPreferences } from "../src/hooks/useLayoutPreferences";
import {
  applyScopedWsEvent,
  applyWorkspaceHydration,
  applyWorkspacesSnapshot,
  EMPTY_MULTI_WORKSPACE_STORE,
  selectActiveWorkspacesSummary,
  selectBackgroundApprovals,
} from "../src/hooks/useMultiWorkspaceState";
import type { AgentSlotState, ApprovalRequest, TaskSpec } from "../src/types/protocol";
import { WARM_DARK_XTERM_THEME } from "../src/types/terminalThemes";
import type { WorkspaceSlice, WorkspacesSnapshotResponse } from "../src/types/workspaces";

const termMocks = vi.hoisted(() => ({
  socketDispose: vi.fn(),
  socketCtor: vi.fn(),
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    parser = { registerCsiHandler: () => ({ dispose: vi.fn() }) };
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    loadAddon(): void {}
    attachCustomKeyEventHandler(): void {}
    open(): void {}
    write(): void {}
    clear(): void {}
    reset(): void {}
    hasSelection(): boolean {
      return false;
    }
    getSelection(): string {
      return "";
    }
    clearSelection(): void {}
    focus(): void {}
    onData() {
      return { dispose: () => {} };
    }
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit(): void {}
  },
}));

vi.mock("../src/services/wsClient", () => ({
  createTerminalSocket: (opts: { readonly workspaceId: string; readonly agentId: string }) => {
    termMocks.socketCtor(opts);
    return {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      dispose: () => termMocks.socketDispose(`${opts.workspaceId}:${opts.agentId}`),
    };
  },
}));

function makeSlot(id: string, status: AgentSlotState["status"]): AgentSlotState {
  return {
    agent_id: id,
    status,
    pid: status === "RUNNING" ? 2000 : null,
    current_task_id: null,
    preset_id: "codex",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  };
}

function makeTask(id: string, title: string): TaskSpec {
  return {
    task_id: id,
    title,
    prompt: "do work",
    verify_cmd: null,
    design_assets: null,
    depends_on: [],
    status: "RUNNING",
    assigned_agent_id: "agent-1",
    worktree_id: null,
    worktree_path: null,
    base_commit: null,
    snapshot_commit: null,
    attempt_count: 1,
    summary_result: null,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
  };
}

function makeApproval(id: string, agentId: string, command: string): ApprovalRequest {
  return {
    request_id: id,
    agent_id: agentId,
    task_id: "task-1",
    action_type: "git_push",
    command,
    cwd: "E:/repo-b",
    reason: "Push requires confirmation",
    approved: null,
    allow_task_similar: false,
    created_at: "2026-11-29T00:00:00Z",
  };
}

const twoRepoSnapshot: WorkspacesSnapshotResponse = {
  revision: 1,
  workspaces: [
    {
      workspace_id: "ws-a",
      repo_root: "E:/repos/repo-a",
      branch: "main",
      head_commit: "aaa1111",
      is_git_repo: true,
      active_agents: 0,
      orchestrator_running: false,
      pending_approvals: 0,
    },
    {
      workspace_id: "ws-b",
      repo_root: "E:/repos/repo-b",
      branch: "feat/api",
      head_commit: "bbb2222",
      is_git_repo: true,
      active_agents: 0,
      orchestrator_running: false,
      pending_approvals: 0,
    },
  ],
  active_workspace_id: "ws-a",
  recent_workspaces: ["E:/repos/repo-a", "E:/repos/repo-b", "E:/repos/repo-c"],
};

function makeSlice(
  wsId: string,
  repoRoot: string,
  agents: readonly AgentSlotState[],
): WorkspaceSlice {
  return {
    summary: {
      workspace_id: wsId,
      repo_root: repoRoot,
      branch: "main",
      head_commit: "abc1234",
      is_git_repo: true,
      active_agents: agents.filter((a) => a.status === "RUNNING").length,
      orchestrator_running: false,
      pending_approvals: 0,
    },
    info: null,
    tasks: [],
    agents,
    orchestratorRunning: false,
    autoFixEnabled: true,
    approvals: [],
    loaded: true,
  };
}

function KeepAliveHarness({
  activeWorkspaceId,
  workspaceOrder,
  workspacesById,
}: {
  readonly activeWorkspaceId: string;
  readonly workspaceOrder: readonly string[];
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
}) {
  const layout = useLayoutPreferences();
  const activeSlots = workspacesById[activeWorkspaceId]?.agents ?? [];
  return createElement(TerminalWorkspace, {
    activeWorkspaceId,
    workspaceOrder,
    workspacesById,
    slots: activeSlots,
    aliases: {},
    layout,
    focusedAgentId: "agent-1",
    expandedAgentId: null,
    renamingAgentId: null,
    busyKeys: new Set<string>(),
    canStartManual: true,
    xtermTheme: WARM_DARK_XTERM_THEME,
    onFocusAgent: () => {},
    onToggleExpandPane: () => {},
    onStartRename: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    onRegisterWriter: () => {},
    onStartManual: () => {},
    onKill: () => {},
    onInspect: () => {},
  });
}

function SidebarTwoRepoHarness({
  sliceA,
  sliceB,
  onStartAgent,
}: {
  readonly sliceA: WorkspaceSlice;
  readonly sliceB: WorkspaceSlice;
  readonly onStartAgent: (workspaceId: string, agentId: string) => void;
}) {
  const layout = useLayoutPreferences();
  const { aliases, aliasesByRepo, setAlias, clearAlias } = useAgentAliases("E:/repos/repo-a");
  return createElement(WorkspaceSidebar, {
    layout,
    workspaceOrder: ["ws-a", "ws-b"],
    workspacesById: { "ws-a": sliceA, "ws-b": sliceB },
    activeWorkspaceId: "ws-a",
    recentWorkspaces: [],
    defaultPreset: "codex",
    slots: sliceA.agents,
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
    onResetAlias: (id, targetRepo) => clearAlias(id, targetRepo),
    onBrowseFiles: () => {},
    onInspectDiff: () => {},
    onStartAgent,
    onKillAgent: () => {},
    onNewTask: () => {},
    onDeleteTask: () => {},
    onRetryTask: () => {},
    onInspectTask: () => {},
  });
}

describe("Phase A Multi-Workspace Architecture", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
    window.localStorage.clear();
    termMocks.socketCtor.mockClear();
    termMocks.socketDispose.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("isolates per-workspace state slices, sync cursors, and scoped WS events with zero cross-repo leakage", () => {
    let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, twoRepoSnapshot);
    store = applyWorkspaceHydration(store, "ws-a", {
      tasks: [makeTask("t-a1", "Repo A Task")],
      agents: [makeSlot("agent-1", "RUNNING")],
      orchestratorRunning: true,
      loaded: true,
    });
    store = applyWorkspaceHydration(store, "ws-b", {
      tasks: [makeTask("t-b1", "Repo B Task")],
      agents: [makeSlot("agent-1", "IDLE")],
      orchestratorRunning: false,
      loaded: true,
    });

    store = applyScopedWsEvent(store, {
      type: "task_updated",
      workspace_id: "ws-b",
      payload: makeTask("t-b2", "Repo B Live Task"),
    });
    store = applyScopedWsEvent(store, {
      type: "task_deleted",
      workspace_id: "ws-a",
      payload: { task_id: "t-a1" },
    });

    expect(store.workspacesById["ws-a"]?.tasks).toEqual([]);
    expect(store.workspacesById["ws-b"]?.tasks.map((t) => t.task_id)).toEqual(["t-b1", "t-b2"]);

    const registry = createWorkspaceSyncRegistry();
    const epochA = registry.get("ws-a").beginRefresh();
    const epochB = registry.get("ws-b").beginRefresh();
    registry.recordEvent({
      type: "agent_status",
      workspace_id: "ws-a",
      payload: makeSlot("agent-1", "VERIFYING"),
    });
    registry.recordEvent({
      type: "agent_status",
      workspace_id: "ws-b",
      payload: makeSlot("agent-2", "RUNNING"),
    });
    const mergedA = registry.get("ws-a").finishRefresh(epochA, {
      tasks: [],
      agents: [],
      approvals: [],
    });
    const mergedB = registry.get("ws-b").finishRefresh(epochB, {
      tasks: [],
      agents: [],
      approvals: [],
    });
    expect(mergedA?.agents.map((s) => `${s.agent_id}:${s.status}`)).toEqual(["agent-1:VERIFYING"]);
    expect(mergedB?.agents.map((s) => `${s.agent_id}:${s.status}`)).toEqual(["agent-2:RUNNING"]);

    registry.retainOnly(["ws-a"]);
    expect(registry.has("ws-a")).toBe(true);
    expect(registry.has("ws-b")).toBe(false);
  });

  it("keeps TerminalWorkspace panes mounted (hidden + inert) across workspace focus switches and prunes on close", async () => {
    const sliceA = makeSlice("ws-a", "E:/repos/repo-a", [
      makeSlot("agent-1", "RUNNING"),
      makeSlot("agent-2", "IDLE"),
    ]);
    const sliceB = makeSlice("ws-b", "E:/repos/repo-b", [makeSlot("agent-1", "IDLE")]);
    const workspacesById = { "ws-a": sliceA, "ws-b": sliceB };

    await act(async () =>
      root.render(
        createElement(KeepAliveHarness, {
          activeWorkspaceId: "ws-a",
          workspaceOrder: ["ws-a", "ws-b"],
          workspacesById,
        }),
      ),
    );
    expect(termMocks.socketCtor).toHaveBeenCalledTimes(2);

    await act(async () =>
      root.render(
        createElement(KeepAliveHarness, {
          activeWorkspaceId: "ws-b",
          workspaceOrder: ["ws-a", "ws-b"],
          workspacesById,
        }),
      ),
    );
    expect(termMocks.socketDispose).not.toHaveBeenCalled();
    expect(termMocks.socketCtor).toHaveBeenCalledTimes(3);

    const aSlot1 = container.querySelector(
      '[data-workspace-id="ws-a"][data-slot-id="agent-1"]',
    ) as HTMLElement | null;
    const bSlot1 = container.querySelector(
      '[data-workspace-id="ws-b"][data-slot-id="agent-1"]',
    ) as HTMLElement | null;
    expect(aSlot1?.className).toContain("hidden");
    expect(aSlot1?.inert).toBe(true);
    expect(bSlot1?.className).not.toContain("hidden");
    expect(bSlot1?.inert).toBe(false);

    await act(async () =>
      root.render(
        createElement(KeepAliveHarness, {
          activeWorkspaceId: "ws-b",
          workspaceOrder: ["ws-b"],
          workspacesById: { "ws-b": sliceB },
        }),
      ),
    );
    expect(termMocks.socketDispose).toHaveBeenCalledWith("ws-a:agent-1");
    expect(termMocks.socketDispose).toHaveBeenCalledWith("ws-a:agent-2");
    expect(container.querySelector('[data-workspace-id="ws-a"]')).toBeNull();
  });

  it("Q2: displays BackgroundApprovalBanner for non-focused repo without opening ApprovalModal and switches focus on click", async () => {
    let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, twoRepoSnapshot);
    store = applyWorkspaceHydration(store, "ws-a", { approvals: [], loaded: true });
    store = applyWorkspaceHydration(store, "ws-b", { approvals: [], loaded: true });
    store = applyScopedWsEvent(store, {
      type: "approval_required",
      workspace_id: "ws-b",
      payload: makeApproval("req-b1", "agent-3", "git push --force"),
    });

    const activeApprovals = store.workspacesById["ws-a"]?.approvals ?? [];
    const bgApprovals = selectBackgroundApprovals(store);
    expect(activeApprovals).toHaveLength(0);
    expect(bgApprovals).toHaveLength(1);
    expect(bgApprovals[0]?.repoName).toBe("repo-b");

    const onFocusWorkspace = vi.fn();
    await act(async () =>
      root.render(
        createElement(
          "div",
          null,
          createElement(BackgroundApprovalBanner, {
            items: bgApprovals,
            onFocusWorkspace,
          }),
          createElement(ApprovalModal, {
            queue: activeApprovals,
            busy: false,
            onResolve: async () => {},
          }),
        ),
      ),
    );

    expect(container.querySelector('[data-background-approval-banner="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain("高风险操作审批");
    const repoBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("repo-b"),
    );
    expect(repoBtn).toBeDefined();
    await act(async () => {
      repoBtn?.click();
    });
    expect(onFocusWorkspace).toHaveBeenCalledWith("ws-b", "agent-3");
  });

  it("Q4: aggregates active work across multiple open workspaces in CloseConfirmModal", async () => {
    let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, twoRepoSnapshot);
    store = applyWorkspaceHydration(store, "ws-a", {
      agents: [makeSlot("agent-1", "RUNNING"), makeSlot("agent-2", "VERIFYING")],
      orchestratorRunning: true,
      loaded: true,
    });
    store = applyWorkspaceHydration(store, "ws-b", {
      agents: [makeSlot("agent-1", "RUNNING")],
      orchestratorRunning: false,
      loaded: true,
    });

    const summary = selectActiveWorkspacesSummary(store);
    expect(summary).toHaveLength(2);
    expect(computeEffectiveActiveWorkspaces("daemon_failed", summary)).toEqual([]);
    expect(computeEffectiveActiveWorkspaces("ready", summary)).toHaveLength(2);

    await act(async () =>
      root.render(
        createElement(CloseConfirmModal, {
          open: true,
          busy: false,
          activeWorkspaces: summary,
          onCancel: () => {},
          onConfirmForceClose: async () => {},
        }),
      ),
    );

    const summaryBox = container.querySelector('[data-close-workspace-summary="true"]');
    expect(summaryBox).not.toBeNull();
    expect(summaryBox?.textContent).toContain("repo-a");
    expect(summaryBox?.textContent).toContain("repo-b");
    expect(summaryBox?.textContent).toContain("活跃 Agent：3");
    expect(summaryBox?.textContent).toContain("编排器运行中");
  });

  it("P1-4: background context menu resets only background repo alias and evaluates canStart per workspace", async () => {
    window.localStorage.setItem(
      "ah.agentAliases.v1",
      JSON.stringify({
        "E:/repos/repo-a": { "agent-1": "ActiveAlias" },
        "E:/repos/repo-b": { "agent-1": "BgAlias" },
      }),
    );

    const sliceA: WorkspaceSlice = {
      ...makeSlice("ws-a", "E:/repos/repo-a", [makeSlot("agent-1", "RUNNING")]),
      orchestratorRunning: true,
    };
    const sliceB: WorkspaceSlice = {
      ...makeSlice("ws-b", "E:/repos/repo-b", [makeSlot("agent-1", "IDLE")]),
      orchestratorRunning: false,
    };
    const onStartAgent = vi.fn();
    await act(async () =>
      root.render(createElement(SidebarTwoRepoHarness, { sliceA, sliceB, onStartAgent })),
    );

    const moreBgBtn = container.querySelector('button[aria-label="BgAlias 更多操作"]');
    expect(moreBgBtn).not.toBeNull();
    await act(async () => {
      moreBgBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const menuItems = Array.from(container.querySelectorAll('button[role="menuitem"]'));
    const startItem = menuItems.find((b) => b.textContent?.includes("启动手动终端")) as
      | HTMLButtonElement
      | undefined;
    expect(startItem).toBeDefined();
    expect(startItem?.disabled).toBe(false);

    const resetItem = menuItems.find((b) => b.textContent?.includes("恢复默认名称"));
    expect(resetItem).toBeDefined();
    await act(async () => {
      resetItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const stored = JSON.parse(
      window.localStorage.getItem("lockbay.agentAliases.v1") ?? "{}",
    ) as Record<string, Record<string, string>>;
    expect(stored["E:/repos/repo-a"]?.["agent-1"]).toBe("ActiveAlias");
    expect(stored["E:/repos/repo-b"]).toBeUndefined();

    const moreBgAfterReset = container.querySelector(
      '[data-workspace-node="ws-b"] button[aria-label="agent-1 更多操作"]',
    );
    await act(async () => {
      moreBgAfterReset?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const startBgItem = Array.from(container.querySelectorAll('button[role="menuitem"]')).find(
      (b) => b.textContent?.includes("启动手动终端"),
    );
    await act(async () => {
      startBgItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onStartAgent).toHaveBeenCalledWith("ws-b", "agent-1");
  });

  it("P1-5: ignores out-of-order WorkspacesSnapshotResponse with lower revision so closed repo is not resurrected", () => {
    let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, {
      ...twoRepoSnapshot,
      revision: 2,
    });
    expect(store.workspaceOrder).toEqual(["ws-a", "ws-b"]);

    const afterClose: WorkspacesSnapshotResponse = {
      revision: 3,
      workspaces: [twoRepoSnapshot.workspaces[0] as (typeof twoRepoSnapshot.workspaces)[number]],
      active_workspace_id: "ws-a",
      recent_workspaces: twoRepoSnapshot.recent_workspaces,
    };
    store = applyWorkspacesSnapshot(store, afterClose);
    expect(store.workspaceOrder).toEqual(["ws-a"]);
    expect(store.lastRevision).toBe(3);

    store = applyWorkspacesSnapshot(store, { ...twoRepoSnapshot, revision: 2 });
    expect(store.workspaceOrder).toEqual(["ws-a"]);
    expect(store.workspacesById["ws-b"]).toBeUndefined();
    expect(store.lastRevision).toBe(3);
  });

  it("P2-4: preserves authoritative summary.pending_approvals when unloaded background slice receives WS events", () => {
    const snapshotWithPending: WorkspacesSnapshotResponse = {
      revision: 1,
      workspaces: [
        twoRepoSnapshot.workspaces[0] as (typeof twoRepoSnapshot.workspaces)[number],
        {
          ...(twoRepoSnapshot.workspaces[1] as (typeof twoRepoSnapshot.workspaces)[number]),
          pending_approvals: 3,
          active_agents: 2,
        },
      ],
      active_workspace_id: "ws-a",
      recent_workspaces: twoRepoSnapshot.recent_workspaces,
    };

    let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, snapshotWithPending);
    expect(store.workspacesById["ws-b"]?.loaded).toBe(false);
    expect(store.workspacesById["ws-b"]?.summary.pending_approvals).toBe(3);

    store = applyScopedWsEvent(store, {
      type: "approval_required",
      workspace_id: "ws-b",
      payload: makeApproval("req-b1", "agent-1", "git push"),
    });
    expect(store.workspacesById["ws-b"]?.summary.pending_approvals).toBe(3);

    store = applyScopedWsEvent(store, {
      type: "approval_resolved",
      workspace_id: "ws-b",
      payload: makeApproval("req-b1", "agent-1", "git push"),
    });
    expect(store.workspacesById["ws-b"]?.summary.pending_approvals).toBe(3);

    store = applyScopedWsEvent(store, {
      type: "agent_status",
      workspace_id: "ws-b",
      payload: makeSlot("agent-1", "IDLE"),
    });
    expect(store.workspacesById["ws-b"]?.summary.active_agents).toBe(2);
  });
});
