// @vitest-environment happy-dom
import { act, createElement, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalWorkspace } from "../src/components/TerminalWorkspace";
import { WorkspaceSidebar } from "../src/components/WorkspaceSidebar";
import { LAYOUT_PREFS_V2_KEY } from "../src/hooks/layoutPrefsSchema";
import {
  clampSplitRatioForContainer,
  computeNextClosedSlotIds,
  computeNextOpenedSlotIds,
  computeSplitRatioBounds,
  computeTerminalGridGeometry,
  resolveRepoLayoutPrefs,
  resolveStartAllSlotIds,
} from "../src/hooks/terminalSplitLayout";
import {
  type LayoutPreferencesHandle,
  useLayoutPreferences,
} from "../src/hooks/useLayoutPreferences";
import {
  buildOpenSlots,
  isSlotHiddenRunning,
  mergeSidebarSlots,
} from "../src/hooks/useWorkbenchLayout";
import { useWorkbenchPaneLayout } from "../src/hooks/useWorkbenchPaneLayout";
import type { AgentSlotState, WorkspaceInfo } from "../src/types/protocol";
import { WARM_DARK_XTERM_THEME } from "../src/types/terminalThemes";
import type { WorkspaceSlice } from "../src/types/workspaces";

const mocks = vi.hoisted(() => ({
  socketCtor: vi.fn(),
  socketDispose: vi.fn(),
  termDispose: vi.fn(),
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
    dispose(): void {
      mocks.termDispose();
    }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit(): void {}
  },
}));

vi.mock("../src/services/wsClient", () => ({
  createTerminalSocket: (opts: unknown) => {
    mocks.socketCtor(opts);
    return { sendInput: vi.fn(), sendResize: vi.fn(), dispose: mocks.socketDispose };
  },
}));

function makeSlot(id: string, status: AgentSlotState["status"] = "IDLE"): AgentSlotState {
  return {
    agent_id: id,
    status,
    pid: status === "RUNNING" ? 2026 : null,
    current_task_id: null,
    preset_id: "codex",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  };
}

function makeSlice(
  wsId: string,
  repoRoot: string,
  agents: readonly AgentSlotState[],
): WorkspaceSlice {
  const info: WorkspaceInfo = {
    workspace_id: wsId,
    repo_root: repoRoot,
    branch: "main",
    head_commit: "abc1234",
    is_git_repo: true,
    recent_workspaces: [],
  };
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
    info,
    tasks: [],
    agents,
    orchestratorRunning: false,
    autoFixEnabled: true,
    approvals: [],
    loaded: true,
  };
}

interface HarnessBox {
  layout: LayoutPreferencesHandle | null;
  openSlotIds: readonly string[];
  addSlot: (id?: string) => void;
  hideSlot: (id: string) => void;
}

function Phase2WorkspaceHarness(props: {
  readonly wsId: string;
  readonly repoRoot: string;
  readonly agents: readonly AgentSlotState[];
  readonly onKill: (id: string) => void;
  readonly box: HarnessBox;
}) {
  const layout = useLayoutPreferences();
  const pane = useWorkbenchPaneLayout(layout);
  const [focusedAgentId, setFocusedAgentId] = useState("agent-1");
  const repoPrefs = resolveRepoLayoutPrefs(layout.prefs.byRepo, props.repoRoot, 2);
  const openSlotIds = repoPrefs.openSlotIds;
  const slots = useMemo(
    () => buildOpenSlots({ agents: props.agents, openSlotIds, defaultPreset: "codex" }),
    [openSlotIds, props.agents],
  );
  const addSlot = (id?: string) => {
    const opened = pane.openSlot(props.repoRoot, 2, id);
    if (opened) setFocusedAgentId(opened);
  };
  const hideSlot = (id: string) => {
    const remaining = pane.hideSlot(props.repoRoot, 2, id);
    if (focusedAgentId === id && remaining[0]) setFocusedAgentId(remaining[0]);
  };
  props.box.layout = layout;
  props.box.openSlotIds = openSlotIds;
  props.box.addSlot = addSlot;
  props.box.hideSlot = hideSlot;

  const slice = makeSlice(props.wsId, props.repoRoot, props.agents);
  return createElement(TerminalWorkspace, {
    activeWorkspaceId: props.wsId,
    activeRepoRoot: props.repoRoot,
    openSlotIds,
    workspaceOrder: [props.wsId],
    workspacesById: { [props.wsId]: slice },
    slots,
    aliases: {},
    layout,
    focusedAgentId,
    expandedAgentId: null,
    renamingAgentId: null,
    busyKeys: new Set<string>(),
    canStartManual: true,
    xtermTheme: WARM_DARK_XTERM_THEME,
    onFocusAgent: setFocusedAgentId,
    onToggleExpandPane: () => {},
    onStartRename: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    onRegisterWriter: () => {},
    onStartManual: () => {},
    onKill: props.onKill,
    onInspect: () => {},
    onAddSlot: addSlot,
    onHideSlot: hideSlot,
    onKillAndCloseSlot: (id) => {
      props.onKill(id);
      hideSlot(id);
    },
  });
}

function Phase2SidebarHarness(props: {
  readonly agents: readonly AgentSlotState[];
  readonly initialOpenSlotIds: readonly string[];
  readonly initialTerminalOpen: boolean;
  readonly box: { layout: LayoutPreferencesHandle | null };
}) {
  const layout = useLayoutPreferences();
  const pane = useWorkbenchPaneLayout(layout);
  const [seeded, setSeeded] = useState(false);
  if (!seeded) {
    setSeeded(true);
    layout.patchPrefs((prev) => ({
      ...prev,
      terminalOpen: props.initialTerminalOpen,
      byRepo: {
        "E:/repo-side": {
          openSlotIds: props.initialOpenSlotIds,
          splitDirection: "horizontal",
          threePaneLayout: "left-main",
          colRatio: 0.5,
          rowRatio: 0.5,
        },
      },
    }));
  }
  props.box.layout = layout;
  const openIds = resolveRepoLayoutPrefs(layout.prefs.byRepo, "E:/repo-side", 2).openSlotIds;
  const slots = buildOpenSlots({
    agents: props.agents,
    openSlotIds: openIds,
    defaultPreset: "codex",
  });
  const slice = makeSlice("ws-s", "E:/repo-side", props.agents);

  return createElement(WorkspaceSidebar, {
    layout,
    workspaceOrder: ["ws-s"],
    workspacesById: { "ws-s": slice },
    activeWorkspaceId: "ws-s",
    recentWorkspaces: [],
    defaultPreset: "codex",
    slots,
    tasks: [],
    aliases: {},
    aliasesByRepo: {},
    focusedAgentId: "agent-2",
    renamingAgentId: null,
    busyKeys: new Set<string>(),
    presetReady: true,
    openingWorkspace: false,
    onFocusWorkspace: () => {},
    onCloseWorkspace: () => {},
    onOpenWorkspace: () => {},
    onOpenPicker: () => {},
    onFocusAgent: (_wsId, agentId) => {
      pane.openSlot("E:/repo-side", 2, agentId);
    },
    onStartRename: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    onResetAlias: () => {},
    onBrowseFiles: () => {},
    onInspectDiff: () => {},
    onStartAgent: () => {},
    onKillAgent: () => {},
    onNewTask: () => {},
    onDeleteTask: () => {},
    onRetryTask: () => {},
    onInspectTask: () => {},
  });
}

async function dragSash(
  sash: HTMLElement,
  axis: "col" | "row",
  from: number,
  to: number,
): Promise<void> {
  sash.setPointerCapture = vi.fn();
  sash.hasPointerCapture = () => true;
  sash.releasePointerCapture = vi.fn();
  const downInit = axis === "col" ? { clientX: from } : { clientY: from };
  const moveInit = axis === "col" ? { clientX: to } : { clientY: to };
  await act(async () => {
    sash.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, pointerId: 9, ...downInit, bubbles: true }),
    );
  });
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 9, ...moveInit }));
  });
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 9, ...moveInit }));
  });
}

function findBtn(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent?.includes(text) || b.getAttribute("aria-label") === text,
  );
}

describe("Phase 2 terminal slot toggle, internal split resize, and keep-alive", () => {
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
    mocks.socketCtor.mockClear();
    mocks.socketDispose.mockClear();
    mocks.termDispose.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete document.documentElement.dataset.resizing;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("computes CSS Grid tracks, ratio bounds, and Start All slot sync across 1-4 panes", () => {
    const g1 = computeTerminalGridGeometry({
      visibleSlotIds: ["agent-1"],
      splitDirection: "horizontal",
      threePaneLayout: "left-main",
      colRatio: 0.7,
      rowRatio: 0.7,
    });
    expect(g1.mode).toBe("single");
    expect(g1.sashes).toEqual([]);
    expect(g1.placements["agent-1"]).toEqual({
      slotId: "agent-1",
      gridColumn: "1 / 2",
      gridRow: "1 / 2",
    });

    const g2h = computeTerminalGridGeometry({
      visibleSlotIds: ["agent-1", "agent-2"],
      splitDirection: "horizontal",
      threePaneLayout: "left-main",
      colRatio: 0.9,
      rowRatio: 0.5,
      containerWidth: 1000,
    });
    expect(g2h.mode).toBe("split-2-h");
    expect(g2h.colRatio).toBe(0.8);
    expect(g2h.gridTemplateColumns).toBe("minmax(0, 0.8fr) 1px minmax(0, 0.2fr)");
    expect(g2h.sashes[0]?.kind).toBe("col");

    const g2v = computeTerminalGridGeometry({
      visibleSlotIds: ["agent-1", "agent-2"],
      splitDirection: "vertical",
      threePaneLayout: "left-main",
      colRatio: 0.5,
      rowRatio: 0.1,
      containerHeight: 500,
    });
    expect(g2v.mode).toBe("split-2-v");
    expect(g2v.rowRatio).toBe(0.28);

    const g3Left = computeTerminalGridGeometry({
      visibleSlotIds: ["agent-1", "agent-2", "agent-3"],
      splitDirection: "horizontal",
      threePaneLayout: "left-main",
      colRatio: 0.4,
      rowRatio: 0.6,
    });
    expect(g3Left.mode).toBe("split-3-left");
    expect(g3Left.placements["agent-1"]?.gridRow).toBe("1 / 4");
    expect(g3Left.sashes).toHaveLength(2);

    const g3Top = computeTerminalGridGeometry({
      visibleSlotIds: ["agent-1", "agent-2", "agent-3"],
      splitDirection: "horizontal",
      threePaneLayout: "top-main",
      colRatio: 0.4,
      rowRatio: 0.6,
    });
    expect(g3Top.mode).toBe("split-3-top");
    expect(g3Top.placements["agent-3"]?.gridColumn).toBe("1 / 4");

    const g4 = computeTerminalGridGeometry({
      visibleSlotIds: ["agent-1", "agent-2", "agent-3", "agent-4"],
      splitDirection: "horizontal",
      threePaneLayout: "left-main",
      colRatio: 0.35,
      rowRatio: 0.65,
    });
    expect(g4.mode).toBe("split-4");
    expect(g4.placements["agent-4"]).toEqual({
      slotId: "agent-4",
      gridColumn: "3 / 4",
      gridRow: "3 / 4",
    });

    expect(computeSplitRatioBounds(320, 200)).toEqual({ min: 0.5, max: 0.5 });
    expect(clampSplitRatioForContainer(0.1, 1000, 200)).toBe(0.2);
    expect(computeNextOpenedSlotIds(["agent-1", "agent-3"]).openedId).toBe("agent-2");
    expect(computeNextClosedSlotIds(["agent-1", "agent-2"], "agent-1")).toEqual(["agent-2"]);
    expect(resolveStartAllSlotIds(["agent-2", "agent-4"])).toEqual(["agent-2", "agent-4"]);
    expect(resolveStartAllSlotIds([])).toEqual(["agent-1"]);

    const merged = mergeSidebarSlots(
      [makeSlot("agent-2", "IDLE")],
      [makeSlot("agent-1", "RUNNING"), makeSlot("agent-2", "IDLE")],
    );
    expect(merged.map((s) => s.agent_id)).toEqual(["agent-1", "agent-2"]);
    expect(
      isSlotHiddenRunning(makeSlot("agent-1", "RUNNING"), {
        isActiveWorkspace: true,
        terminalOpen: true,
        openSlotIds: ["agent-2"],
      }),
    ).toBe(true);
  });

  it("handles idle immediate close, last-slot terminal hide, Q2 running popover hide/kill/Esc, and + add", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
    const onKill = vi.fn();
    const box: HarnessBox = {
      layout: null,
      openSlotIds: [],
      addSlot: () => {},
      hideSlot: () => {},
    };
    const agents = [
      makeSlot("agent-1", "RUNNING"),
      makeSlot("agent-2", "IDLE"),
      makeSlot("agent-3", "IDLE"),
      makeSlot("agent-4", "IDLE"),
    ];

    await act(async () =>
      root.render(
        createElement(Phase2WorkspaceHarness, {
          wsId: "ws-a",
          repoRoot: "E:/repo-a",
          agents,
          onKill,
          box,
        }),
      ),
    );
    expect(box.openSlotIds).toEqual(["agent-1", "agent-2"]);

    await act(async () => findBtn(container, "关闭终端 agent-2")?.click());
    expect(container.querySelector("[data-close-slot-popover]")).toBeNull();
    expect(box.openSlotIds).toEqual(["agent-1"]);

    await act(async () => findBtn(container, "关闭终端 agent-1")?.click());
    expect(container.querySelector('[data-close-slot-popover="agent-1"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector("[data-close-slot-popover]")).toBeNull();

    await act(async () => findBtn(container, "关闭终端 agent-1")?.click());
    await act(async () => findBtn(container, "强杀进程并关闭")?.click());
    expect(onKill).toHaveBeenCalledWith("agent-1");
    expect(box.layout?.prefs.terminalOpen).toBe(false);

    await act(async () => box.addSlot("agent-2"));
    await act(async () => box.addSlot("agent-3"));
    await act(async () => box.addSlot("agent-4"));
    await act(async () => findBtn(container, "新增终端槽位")?.click());
    expect(box.openSlotIds).toHaveLength(4);
    expect(findBtn(container, "新增终端槽位")?.disabled).toBe(true);
  });

  it.each(["A9b", "A9c"])(
    "%s disposes only the killed terminal, even when it was the last slot",
    async (scenario) => {
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
      const box: HarnessBox = {
        layout: null,
        openSlotIds: [],
        addSlot: vi.fn(),
        hideSlot: vi.fn(),
      };
      const onKill = vi.fn();
      const render = (running: boolean) =>
        act(async () =>
          root.render(
            <Phase2WorkspaceHarness
              wsId="ws-a"
              repoRoot="E:/repo-a"
              agents={[
                makeSlot("agent-1", running ? "RUNNING" : "IDLE"),
                makeSlot("agent-2", "RUNNING"),
              ]}
              box={box}
              onKill={onKill}
            />,
          ),
        );
      await render(true);
      const first = container.querySelector('[data-slot-id="agent-1"]');
      const second = container.querySelector('[data-slot-id="agent-2"]');
      expect(first).not.toBeNull();
      if (scenario === "A9b") await act(async () => box.hideSlot("agent-2"));
      await act(async () => findBtn(container, "关闭终端 agent-1")?.click());
      await act(async () => findBtn(container, "强杀进程并关闭")?.click());
      expect(onKill).toHaveBeenCalledWith("agent-1");
      await render(false);
      expect(first?.isConnected).toBe(false);
      expect(container.querySelector('[data-slot-id="agent-1"]')).toBeNull();
      expect(container.querySelector('[data-slot-id="agent-2"]')).toBe(second);
      expect(mocks.termDispose).toHaveBeenCalledTimes(1);
      expect(mocks.socketDispose).toHaveBeenCalledTimes(1);
      expect(mocks.socketCtor).toHaveBeenCalledTimes(2);
      await act(async () => box.addSlot("agent-1"));
      expect(mocks.socketCtor).toHaveBeenCalledTimes(3);
      expect(container.querySelector('[data-slot-id="agent-1"]')).not.toBe(first);
    },
  );

  it("toggles 2/3-pane split layouts, commits col/row sash ratios per repo, and resets on dblclick", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
    const box: HarnessBox = {
      layout: null,
      openSlotIds: [],
      addSlot: () => {},
      hideSlot: () => {},
    };
    const agents = [1, 2, 3, 4].map((n) => makeSlot(`agent-${n}`, "IDLE"));

    await act(async () =>
      root.render(
        createElement(Phase2WorkspaceHarness, {
          wsId: "ws-a",
          repoRoot: "E:/repo-a",
          agents,
          onKill: () => {},
          box,
        }),
      ),
    );
    const grid = container.querySelector('[data-terminal-split-grid="true"]');
    expect(grid?.getAttribute("data-split-mode")).toBe("split-2-h");

    const colSash = container.querySelector<HTMLElement>('[data-split-sash="col"]');
    expect(colSash).not.toBeNull();
    if (colSash) await dragSash(colSash, "col", 400, 560);
    expect(box.layout?.prefs.byRepo["E:/repo-a"]?.colRatio).toBe(0.7);

    if (colSash)
      await act(async () => colSash.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(box.layout?.prefs.byRepo["E:/repo-a"]?.colRatio).toBe(0.5);

    await act(async () => findBtn(container, "切换分屏方向")?.click());
    expect(grid?.getAttribute("data-split-mode")).toBe("split-2-v");

    await act(async () => findBtn(container, "新增终端槽位")?.click());
    expect(grid?.getAttribute("data-split-mode")).toBe("split-3-left");
    await act(async () => findBtn(container, "切换三屏布局")?.click());
    expect(grid?.getAttribute("data-split-mode")).toBe("split-3-top");

    await act(async () => findBtn(container, "新增终端槽位")?.click());
    expect(grid?.getAttribute("data-split-mode")).toBe("split-4");
    const rowSash = container.querySelector<HTMLElement>('[data-split-sash="row"]');
    if (rowSash) await dragSash(rowSash, "row", 300, 180);
    expect(box.layout?.prefs.byRepo["E:/repo-a"]?.rowRatio).toBe(0.3);

    await act(async () =>
      root.render(
        createElement(Phase2WorkspaceHarness, {
          wsId: "ws-b",
          repoRoot: "E:/repo-b",
          agents,
          onKill: () => {},
          box,
        }),
      ),
    );
    expect(grid?.getAttribute("data-split-mode")).toBe("split-2-h");
    const saved = JSON.parse(window.localStorage.getItem(LAYOUT_PREFS_V2_KEY) ?? "{}");
    expect(saved.byRepo["E:/repo-a"]?.openSlotIds).toHaveLength(4);
    expect(saved.byRepo["E:/repo-a"]?.rowRatio).toBe(0.3);
  });

  it("keeps exact xterm DOM nodes and WS connections alive across layout switches and hide/restore", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
    const box: HarnessBox = {
      layout: null,
      openSlotIds: [],
      addSlot: () => {},
      hideSlot: () => {},
    };
    const agents = [
      makeSlot("agent-1", "RUNNING"),
      makeSlot("agent-2", "IDLE"),
      makeSlot("agent-3", "IDLE"),
    ];

    await act(async () =>
      root.render(
        createElement(Phase2WorkspaceHarness, {
          wsId: "ws-k",
          repoRoot: "E:/repo-k",
          agents,
          onKill: () => {},
          box,
        }),
      ),
    );
    const slot1El = container.querySelector<HTMLElement>('[data-slot-id="agent-1"]');
    expect(mocks.socketCtor).toHaveBeenCalledTimes(2);

    await act(async () => findBtn(container, "切换分屏方向")?.click());
    await act(async () => findBtn(container, "新增终端槽位")?.click());
    await act(async () => findBtn(container, "切换三屏布局")?.click());
    await act(async () => findBtn(container, "标签模式")?.click());
    await act(async () => findBtn(container, "网格模式")?.click());

    await act(async () => findBtn(container, "关闭终端 agent-1")?.click());
    await act(async () => findBtn(container, "仅隐藏到后台保活")?.click());
    expect(slot1El?.className).toContain("hidden");
    expect(slot1El?.inert).toBe(true);
    expect(mocks.socketDispose).not.toHaveBeenCalled();
    expect(mocks.termDispose).not.toHaveBeenCalled();

    await act(async () => findBtn(container, "新增终端槽位")?.click());
    expect(container.querySelector('[data-slot-id="agent-1"]')).toBe(slot1El);
    expect(slot1El?.inert).toBe(false);
    expect(mocks.socketDispose).not.toHaveBeenCalled();
  });

  it("shows 后台运行 badge in WorkspaceSidebar for hidden running slot and restores on click", async () => {
    const box: { layout: LayoutPreferencesHandle | null } = { layout: null };
    const agents = [makeSlot("agent-1", "RUNNING"), makeSlot("agent-2", "IDLE")];

    await act(async () =>
      root.render(
        createElement(Phase2SidebarHarness, {
          agents,
          initialOpenSlotIds: ["agent-2"],
          initialTerminalOpen: true,
          box,
        }),
      ),
    );
    const badge = container.querySelector('[data-background-running="true"]');
    expect(badge?.textContent).toBe("后台运行");

    const row = Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]')).find(
      (el) => el.textContent?.includes("agent-1"),
    );
    expect(row).toBeDefined();
    await act(async () => row?.click());
    expect(box.layout?.prefs.terminalOpen).toBe(true);
    expect(box.layout?.prefs.byRepo["E:/repo-side"]?.openSlotIds).toContain("agent-1");
    expect(container.querySelector('[data-background-running="true"]')).toBeNull();
  });
});
