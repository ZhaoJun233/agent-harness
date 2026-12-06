// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmptyWorkbenchCanvas } from "../src/components/EmptyWorkbenchCanvas";
import { RightInspectorPanel } from "../src/components/RightInspectorPanel";
import { SplitSash } from "../src/components/SplitSash";
import { WorkbenchMainArea } from "../src/components/WorkbenchMainArea";
import { WorkspaceSidebar } from "../src/components/WorkspaceSidebar";
import { sanitizeLayoutPrefsV2, upsertRepoLayoutPrefs } from "../src/hooks/layoutPrefsMigration";
import {
  DEFAULT_LAYOUT_PREFS_V2,
  LAYOUT_PREFS_V1_KEY,
  LAYOUT_PREFS_V2_KEY,
  SIDEBAR_TREE_DEFAULT_RATIO,
} from "../src/hooks/layoutPrefsSchema";
import type { useHarnessActions } from "../src/hooks/useHarnessActions";
import type { HarnessStateResult } from "../src/hooks/useHarnessState";
import {
  computeEffectiveRightPanelMax,
  type LayoutPreferencesHandle,
  resolveThreePaneGeometry,
  useLayoutPreferences,
} from "../src/hooks/useLayoutPreferences";
import { useSplitResize } from "../src/hooks/useSplitResize";
import type { useWorkbenchControllers } from "../src/hooks/useWorkbenchControllers";
import { useWorkbenchPaneLayout } from "../src/hooks/useWorkbenchPaneLayout";
import type { WorkbenchSessionPrefs } from "../src/hooks/useWorkbenchSessionPrefs";
import { useWorkbenchShortcuts } from "../src/hooks/useWorkbenchShortcuts";
import type { useWorkspaceNavigation } from "../src/hooks/useWorkspaceNavigation";
import { WARM_DARK_XTERM_THEME } from "../src/types/terminalThemes";

vi.mock("../src/hooks/useAgentTerminal", () => ({
  useAgentTerminal: () => ({
    containerRef: { current: null },
    wsStatus: "open",
    hasOutput: false,
    clearTerminal() {},
  }),
}));

vi.mock("../src/services/apiClient", async (load) => ({
  ...(await load<object>()),
  createApiClient: () => ({
    getWorktreeDiff: vi.fn().mockResolvedValue({
      worktree_id: null,
      base_commit: null,
      diff: "",
      files: [],
    }),
    getTaskLog: vi.fn().mockResolvedValue({ task_id: "t-1", log: "" }),
    mergeWorktree: vi.fn(),
    removeWorktree: vi.fn(),
  }),
}));

function LayoutHookHarness(props: { readonly box: { current: LayoutPreferencesHandle | null } }) {
  props.box.current = useLayoutPreferences();
  return createElement("div");
}

function ResizeHarness(props: {
  readonly axis: "col" | "row";
  readonly initial: number;
  readonly min: number;
  readonly max: number;
  readonly snap?: number;
  readonly onCommit: (val: number) => void;
  readonly onSnap?: () => void;
  readonly onReset?: () => void;
}) {
  const resize = useSplitResize({
    axis: props.axis,
    value: props.initial,
    min: props.min,
    max: props.max,
    snapCollapseThreshold: props.snap,
    onCommit: props.onCommit,
    onSnapCollapse: props.onSnap,
    onReset: props.onReset,
  });
  return createElement(SplitSash, {
    axis: props.axis,
    label: "test-sash",
    valueNow: resize.liveValue ?? props.initial,
    valueMin: props.min,
    valueMax: props.max,
    dragging: resize.dragging,
    snappedCollapsed: resize.snappedCollapsed,
    badgeText: `${resize.liveValue ?? props.initial} px`,
    onPointerDown: resize.handlePointerDown,
    onDoubleClick: resize.handleDoubleClick,
    onKeyDown: resize.handleKeyDown,
  });
}

function SidebarBox(props: { readonly box: { current: LayoutPreferencesHandle | null } }) {
  const layout = useLayoutPreferences();
  props.box.current = layout;
  return createElement(WorkspaceSidebar, {
    layout,
    workspaceOrder: [],
    workspacesById: {},
    activeWorkspaceId: null,
    recentWorkspaces: [],
    defaultPreset: "shell",
    slots: [],
    tasks: [],
    aliases: {},
    aliasesByRepo: {},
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

function ShortcutBox(props: { readonly onToggleTerminal: () => void }) {
  useWorkbenchShortcuts({
    hasOpenContextMenu: false,
    isRenaming: false,
    hasNonSecurityModal: false,
    isRightPanelOpen: false,
    onToggleSidebar: () => {},
    onToggleTerminal: props.onToggleTerminal,
    onToggleRightPanel: () => {},
    onCycleTheme: () => {},
    onStartRenameFocused: () => {},
    onCloseContextMenu: () => {},
    onCancelRename: () => {},
    onCloseModals: () => {},
    onCloseRightPanel: () => {},
  });
  return createElement("div");
}

function MainAreaHarness(props: {
  readonly layoutBox: { current: LayoutPreferencesHandle | null };
}) {
  const layout = useLayoutPreferences();
  const pane = useWorkbenchPaneLayout(layout);
  props.layoutBox.current = layout;

  const state = {
    workspaceOrder: ["ws-1"],
    workspacesById: {
      "ws-1": {
        summary: {
          workspace_id: "ws-1",
          repo_root: "/repo/a",
          branch: "main",
          head_commit: null,
          is_git_repo: true,
          active_agents: 0,
          pending_approvals: 0,
          orchestrator_running: false,
        },
        agents: [],
        tasks: [],
        approvals: [],
        orchestratorRunning: false,
        autoFixEnabled: true,
        activeWorktreeId: null,
        snapshotRevision: 1,
      },
    },
    activeWorkspaceId: "ws-1",
    workspace: {
      workspace_id: "ws-1",
      repo_root: "/repo/a",
      branch: "main",
      head_commit: null,
      is_git_repo: true,
      recent_workspaces: [],
    },
    recentWorkspaces: [],
    tasks: [],
    agents: [],
    approvals: [],
    presets: [],
    orchestratorRunning: false,
    autoFixEnabled: true,
    wsStatus: "open",
    hasActiveWork: false,
    backgroundApprovals: [],
    refreshAll: async () => {},
  } as unknown as HarnessStateResult;

  const actions = {
    busyKeys: new Set<string>(),
    isBusy: () => false,
    killAgent: async () => {},
    deleteTask: async () => {},
  } as unknown as ReturnType<typeof useHarnessActions>;

  const prefs = {
    selectedPreset: "shell",
    focusedAgentId: "agent-1",
    expandedAgentId: null,
    renameTarget: null,
    setPickerOpen: () => {},
    setTaskFormMode: () => {},
    setFocusedAgentId: () => {},
    toggleExpandPane: () => {},
    startRename: () => {},
    cancelRename: () => {},
    registerWriter: () => {},
    insertPathToTerminal: () => {},
    insertSnippetToTerminal: () => true,
  } as unknown as WorkbenchSessionPrefs;

  const ctrl = {
    pane,
    wideInspector: pane.wideInspector,
    presetReady: true,
    focusedTerminalRunning: false,
    workspaceFiles: {
      sourceWorktreeId: null,
      setSourceWorktreeId: () => {},
      rootLabel: "/repo/a",
      entriesByDir: { "": [] },
      expandedDirs: new Set<string>(),
      selectedRelPath: null,
      preview: null,
      treeLoading: false,
      previewLoading: false,
      error: null,
      toggleDir: () => {},
      selectFile: async () => {},
      refreshRoot: () => {},
    },
    codeEditor: {
      tabs: [],
      activeTabId: null,
      totalDirtyCount: 0,
      savingTabId: null,
      selectTab: () => {},
      closeTab: () => {},
      setDraftContent: () => {},
      saveActiveFile: async () => false,
      reloadFromDisk: async () => {},
      openFile: async () => {},
    },
    previewSession: {
      session: null,
      loading: false,
      error: null,
      cdpStatus: null,
      connect: async () => {},
      disconnect: async () => {},
    },
    openDesignTask: () => {},
    changeRightPanelWidth: pane.commitRightPanelWidth,
    toggleWideInspector: pane.toggleWideInspector,
    closeRightPanel: pane.closeRightPanel,
    setContextMenuOpen: () => {},
    focusWorkspaceAgent: () => {},
    startWorkspaceRename: () => {},
    commitRename: () => {},
    openAgentTab: () => {},
    startWorkspaceAgent: () => {},
    openTaskTab: () => {},
    startManual: () => {},
  } as unknown as ReturnType<typeof useWorkbenchControllers>;

  const navigation = {
    navigate: () => {},
    cancel: () => {},
  } as unknown as ReturnType<typeof useWorkspaceNavigation>;

  return createElement(WorkbenchMainArea, {
    state,
    actions,
    prefs,
    theme: {
      themeMode: "dark",
      resolvedTheme: "dark",
      terminalForceDark: true,
      xtermTheme: WARM_DARK_XTERM_THEME,
      setThemeMode: () => {},
      cycleTheme: () => {},
      setTerminalForceDark: () => {},
    },
    layout,
    ctrl,
    navigation,
    aliases: {},
    aliasesByRepo: {},
    visibleSlots: [
      {
        agent_id: "agent-1",
        status: "IDLE",
        pid: null,
        current_task_id: null,
        preset_id: "shell",
        worktree_id: null,
        worktree_path: null,
        last_error: null,
      },
    ],
    diffTarget: null,
    onClearAlias: () => {},
    onOpenWorkspace: async () => {},
    onRequestCloseWorkspace: () => {},
  });
}

describe("Phase 1 layout preferences, split resize, and three-region free toggle", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.localStorage.clear();
    delete document.documentElement.dataset.resizing;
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

  it("migrates v1 preferences to v2 with clamped bounds, LRU 16-repo cap, and reset", async () => {
    window.localStorage.setItem(
      LAYOUT_PREFS_V1_KEY,
      JSON.stringify({
        sidebarOpen: false,
        sidebarWidth: 999,
        rightPanelOpen: true,
        rightPanelWidth: 500,
        activeInspectorTab: "files",
        expandedTaskBoard: false,
        terminalFontSize: 22,
      }),
    );

    const box: { current: LayoutPreferencesHandle | null } = { current: null };
    await act(async () => root.render(createElement(LayoutHookHarness, { box })));

    expect(box.current?.prefs.version).toBe(2);
    expect(box.current?.prefs.sidebarOpen).toBe(false);
    expect(box.current?.prefs.sidebarWidth).toBe(480);
    expect(box.current?.prefs.terminalOpen).toBe(true);
    expect(box.current?.prefs.activeInspectorTab).toBe("files");
    expect(box.current?.prefs.expandedTaskBoard).toBe(false);
    expect(box.current?.prefs.terminalFontSize).toBe(16);
    expect(box.current?.prefs.rightPanelRatio).toBeGreaterThan(0.24);
    expect(window.localStorage.getItem(LAYOUT_PREFS_V2_KEY)).not.toBeNull();

    let byRepo = {};
    for (let i = 1; i <= 17; i += 1) {
      byRepo = upsertRepoLayoutPrefs(byRepo, `/repo/${i}`, { colRatio: 0.65 });
    }
    expect(Object.keys(byRepo)).toHaveLength(16);
    expect(Object.hasOwn(byRepo, "/repo/1")).toBe(false);
    expect(Object.hasOwn(byRepo, "/repo/17")).toBe(true);

    const clamped = sanitizeLayoutPrefsV2({
      ...DEFAULT_LAYOUT_PREFS_V2,
      sidebarWidth: 90,
      sidebarTreeRatio: 0.95,
      rightPanelRatio: 0.1,
      fileTreeWidth: 80,
      diffSidebarWidth: 500,
      designCardHeight: 900,
    });
    expect(clamped.sidebarWidth).toBe(180);
    expect(clamped.sidebarTreeRatio).toBe(0.8);
    expect(clamped.rightPanelRatio).toBe(0.24);
    expect(clamped.fileTreeWidth).toBe(160);
    expect(clamped.diffSidebarWidth).toBe(360);
    expect(clamped.designCardHeight).toBe(480);

    await act(async () => {
      box.current?.resetLayoutPrefs();
    });
    expect(box.current?.prefs).toEqual(DEFAULT_LAYOUT_PREFS_V2);

    window.localStorage.removeItem(LAYOUT_PREFS_V1_KEY);
    window.localStorage.setItem(LAYOUT_PREFS_V2_KEY, "{broken-json");
    const boxFallback: { current: LayoutPreferencesHandle | null } = { current: null };
    await act(async () => root.render(createElement(LayoutHookHarness, { box: boxFallback })));
    expect(boxFallback.current?.prefs).toEqual(DEFAULT_LAYOUT_PREFS_V2);
  });

  it("computes full-width inspector when terminal closed and auto-collapses sidebar on narrow viewport", () => {
    expect(computeEffectiveRightPanelMax(1280, 280, false)).toBe(1000);

    const fullRight = resolveThreePaneGeometry({
      viewportWidth: 1280,
      sidebarOpen: true,
      sidebarWidth: 280,
      terminalOpen: false,
      rightPanelOpen: true,
      rightPanelRatio: 0.42,
      wideInspector: false,
    });
    expect(fullRight.rightPanelFullWidth).toBe(true);
    expect(fullRight.effectiveRightPanelWidth).toBe(1000);

    const mediumThreePane = resolveThreePaneGeometry({
      viewportWidth: 1024,
      sidebarOpen: true,
      sidebarWidth: 268,
      terminalOpen: true,
      rightPanelOpen: true,
      rightPanelRatio: 0.4,
      wideInspector: false,
    });
    expect(mediumThreePane.sidebarAutoCollapsed).toBe(false);
    expect(mediumThreePane.effectiveSidebarOpen).toBe(true);

    const narrowAuto = resolveThreePaneGeometry({
      viewportWidth: 780,
      sidebarOpen: true,
      sidebarWidth: 268,
      terminalOpen: true,
      rightPanelOpen: true,
      rightPanelRatio: 0.4,
      wideInspector: false,
    });
    expect(narrowAuto.sidebarAutoCollapsed).toBe(true);
    expect(narrowAuto.effectiveSidebarOpen).toBe(false);
  });

  it("sets pointer capture and root iframe shield on drag, commits once on pointerup, snaps, and resets", async () => {
    const cssText = fs.readFileSync(path.resolve(process.cwd(), "src/index.css"), "utf8");
    expect(cssText).toMatch(/:root\[data-resizing\]\s+iframe\s*\{[^}]*pointer-events:\s*none/);

    const onCommit = vi.fn();
    const onSnap = vi.fn();
    const onReset = vi.fn();
    await act(async () =>
      root.render(
        createElement(ResizeHarness, {
          axis: "col",
          initial: 268,
          min: 180,
          max: 480,
          snap: 130,
          onCommit,
          onSnap,
          onReset,
        }),
      ),
    );

    const sash = container.querySelector('[data-split-sash="col"]') as HTMLElement;
    const captureSpy = vi.fn();
    sash.setPointerCapture = captureSpy;
    sash.hasPointerCapture = () => true;
    sash.releasePointerCapture = vi.fn();

    await act(async () => {
      sash.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 11, clientX: 268, bubbles: true }),
      );
    });
    expect(captureSpy).toHaveBeenCalledWith(11);
    expect(document.documentElement.dataset.resizing).toBe("col");

    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 11, clientX: 310 }));
      window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 11, clientX: 340 }));
    });
    expect(onCommit).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 11, clientX: 340 }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(340);
    expect(document.documentElement.dataset.resizing).toBeUndefined();

    await act(async () => {
      sash.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 12, clientX: 268, bubbles: true }),
      );
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 12, clientX: 100 }));
    });
    expect(onSnap).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledTimes(1);

    await act(async () => {
      sash.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 13, clientX: 268, bubbles: true }),
      );
      expect(document.documentElement.dataset.resizing).toBe("col");
      window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 13 }));
    });
    expect(document.documentElement.dataset.resizing).toBeUndefined();
    expect(onCommit).toHaveBeenCalledTimes(1);

    await act(async () => {
      sash.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      sash.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      sash.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenNthCalledWith(2, 284);
    expect(onCommit).toHaveBeenNthCalledWith(3, 180);
  });

  it("supports vertical tree/task SplitSash in WorkspaceSidebar without max-h-72 and resets ratio on double click", async () => {
    const box: { current: LayoutPreferencesHandle | null } = { current: null };
    await act(async () => root.render(createElement(SidebarBox, { box })));

    expect(container.querySelector(".max-h-72")).toBeNull();
    const rowSash = container.querySelector('[data-split-sash="row"]') as HTMLElement;
    expect(rowSash).not.toBeNull();

    await act(async () => {
      rowSash.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 21, clientY: 200, bubbles: true }),
      );
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 21, clientY: 320 }));
    });
    expect(box.current?.prefs.sidebarTreeRatio).toBeCloseTo(0.7, 2);

    await act(async () => {
      rowSash.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(box.current?.prefs.sidebarTreeRatio).toBe(SIDEBAR_TREE_DEFAULT_RATIO);
  });

  it("renders inline RightInspectorPanel without fixed overlay, keeps terminal mounted when hidden, and opens EmptyWorkbenchCanvas", async () => {
    const layoutBox: { current: LayoutPreferencesHandle | null } = { current: null };
    window.localStorage.setItem(
      LAYOUT_PREFS_V2_KEY,
      JSON.stringify({ ...DEFAULT_LAYOUT_PREFS_V2, terminalOpen: false, rightPanelOpen: true }),
    );
    await act(async () => root.render(createElement(MainAreaHarness, { layoutBox })));

    const termRegion = container.querySelector('[data-terminal-region="true"]') as HTMLElement;
    expect(termRegion).not.toBeNull();
    expect(termRegion.className).toContain("hidden");
    expect(termRegion.inert).toBe(true);

    const asideList = Array.from(container.querySelectorAll("aside"));
    const rightAside = asideList.find((el) => el.getAttribute("data-workspace-sidebar") !== "true");
    expect(rightAside?.className).toContain("flex-1");
    expect(rightAside?.className).not.toContain("fixed");

    await act(async () => {
      layoutBox.current?.patchPrefs((p) => ({ ...p, rightPanelOpen: false }));
    });
    expect(container.querySelector('[data-empty-workbench="true"]')).not.toBeNull();

    const openTermBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("打开终端画布"),
    );
    await act(async () => {
      openTermBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(layoutBox.current?.prefs.terminalOpen).toBe(true);
    expect(container.querySelector('[data-empty-workbench="true"]')).toBeNull();

    await act(async () =>
      root.render(
        createElement(EmptyWorkbenchCanvas, {
          sidebarOpen: false,
          onOpenTerminal: vi.fn(),
          onOpenCodeEditor: vi.fn(),
          onOpenPreview: vi.fn(),
          onOpenSidebar: vi.fn(),
          onResetLayout: vi.fn(),
        }),
      ),
    );
    expect(container.textContent).toContain("展开左侧栏");

    await act(async () =>
      root.render(
        createElement(RightInspectorPanel, {
          open: true,
          width: 480,
          fullWidth: true,
          activeTab: "log",
          workspaceId: null,
          target: null,
          targetBranch: null,
          aliases: {},
          onChangeTab: () => {},
          onClose: () => {},
          onMutated: async () => {},
        }),
      ),
    );
    expect(container.querySelector("aside")?.className).toContain("flex-1");
    expect(container.querySelector("aside")?.className).not.toContain("fixed");
  });

  it("triggers onToggleTerminal on Ctrl+Backquote shortcut", async () => {
    const onToggleTerminal = vi.fn();
    await act(async () => root.render(createElement(ShortcutBox, { onToggleTerminal })));
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true, bubbles: true }),
      );
    });
    expect(onToggleTerminal).toHaveBeenCalledTimes(1);
  });
});
