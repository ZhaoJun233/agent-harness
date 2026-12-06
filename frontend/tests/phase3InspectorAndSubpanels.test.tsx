// @vitest-environment happy-dom
import { act, createElement, useCallback, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorTabBar } from "../src/components/EditorTabBar";
import { PreviewBrowserTab } from "../src/components/PreviewBrowserTab";
import { RightInspectorPanel } from "../src/components/RightInspectorPanel";
import { WorkspaceFilesTab } from "../src/components/WorkspaceFilesTab";
import {
  closeEditorTabsBatch,
  createTabFromPreview,
  type EditorTab,
  selectBatchCloseKeys,
  updateTabDraft,
} from "../src/hooks/editorTabsState";
import {
  clampDesignCardMaxHeight,
  clampPreviewFreeSize,
  computeNextClosedInspectorTabs,
  computeNextOpenedInspectorTabs,
  getClosedInspectorTabs,
} from "../src/hooks/inspectorTabLayout";
import {
  ALL_INSPECTOR_TABS,
  DEFAULT_LAYOUT_PREFS_V2,
  LAYOUT_PREFS_V2_KEY,
  type LayoutPreferences,
} from "../src/hooks/layoutPrefsSchema";
import {
  type CodeEditorApi,
  type CodeEditorHandle,
  useCodeEditor,
} from "../src/hooks/useCodeEditor";
import {
  type InspectorPanelPrefs,
  useInspectorPanelPrefs,
} from "../src/hooks/useInspectorPanelPrefs";
import {
  type LayoutPreferencesHandle,
  useLayoutPreferences,
} from "../src/hooks/useLayoutPreferences";
import {
  type PreviewApi,
  type PreviewSessionHandle,
  usePreviewSession,
} from "../src/hooks/usePreviewSession";
import type { WorkspaceFilesHandle } from "../src/hooks/useWorkspaceFiles";
import {
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  type PreviewSessionInfo,
} from "../src/types/designMode";
import type { WorkspaceFilePreviewResponse } from "../src/types/requests";

vi.mock("../src/services/apiClient", async (load) => {
  const real = await load<typeof import("../src/services/apiClient")>();
  return {
    ...real,
    createApiClient: () => ({
      probePreviewPorts: vi.fn(async () => ({ ports: [] })),
      getPreviewCdpStatus: vi.fn(async () => ({
        available: false,
        browser_name: null,
        executable_path: null,
      })),
      listPreviewSessions: vi.fn(async () => []),
      createPreviewSession: vi.fn(),
      closePreviewSession: vi.fn(async () => ({ session_id: "s-1", closed: true })),
      createDesignNote: vi.fn(),
      getWorktreeDiff: vi.fn(async () => ({
        worktree_id: "wt-1",
        base_commit: "abc1234",
        diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
        files: [{ path: "src/a.ts", status: "modified", additions: 1, deletions: 1 }],
      })),
      getTaskLog: vi.fn(async () => ({ task_id: "t-1", log: "ok" })),
      mergeWorktree: vi.fn(),
      removeWorktree: vi.fn(),
    }),
  };
});

function makeFilePreview(relPath: string): WorkspaceFilePreviewResponse {
  return {
    rel_path: relPath,
    worktree_id: null,
    language_hint: "typescript",
    content: `// ${relPath}\n`,
    etag: `etag-${relPath}`,
    mtime_ns: 1,
    editable: true,
    readonly_reason: null,
    redacted: false,
    is_binary: false,
    truncated: false,
    size: 16,
    line_count: 1,
  };
}

function makeSession(id = "prev-p3"): PreviewSessionInfo {
  return {
    session_id: id,
    workspace_id: "ws-1",
    target_url: "http://127.0.0.1:5173",
    proxy_origin: "http://127.0.0.1:49300",
    proxy_url: "http://127.0.0.1:49300/?__harness_preview_token=tok-p3",
    session_token: "tok-p3",
    created_at: "2026-12-06T15:00:00Z",
  };
}

function makeSelection(): DesignElementSelection {
  return {
    pageUrl: "http://127.0.0.1:5173/",
    viewport: { width: 1280, height: 720 },
    selector: ".hero-btn",
    tagName: "button",
    outerHtml: "<button class='hero-btn'>Go</button>",
    computedStyles: { display: "flex" },
    boundingRect: { x: 10, y: 20, width: 140, height: 40 },
    textSummary: "Go",
    sourceHint: null,
    breadcrumbs: ["main", "button.hero-btn"],
    hasParent: true,
    hasChild: false,
    consoleErrors: [],
  };
}

function dragSashX(el: HTMLElement, startX: number, endX: number): void {
  el.setPointerCapture = vi.fn();
  el.hasPointerCapture = () => true;
  el.releasePointerCapture = vi.fn();
  el.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, pointerId: 21, clientX: startX, bubbles: true }),
  );
  window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 21, clientX: endX }));
  window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 21, clientX: endX }));
}

function dragSashY(el: HTMLElement, startY: number, endY: number): void {
  el.setPointerCapture = vi.fn();
  el.hasPointerCapture = () => true;
  el.releasePointerCapture = vi.fn();
  el.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, pointerId: 22, clientY: startY, bubbles: true }),
  );
  window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 22, clientY: endY }));
  window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 22, clientY: endY }));
}

function DynamicInspectorHarness({
  layoutBox,
  prefsBox,
}: {
  readonly layoutBox: { current: LayoutPreferencesHandle | null };
  readonly prefsBox: { current: InspectorPanelPrefs | null };
}) {
  const layout = useLayoutPreferences();
  const inspector = useInspectorPanelPrefs(layout);
  layoutBox.current = layout;
  prefsBox.current = inspector;
  return createElement(RightInspectorPanel, {
    open: layout.prefs.rightPanelOpen,
    width: 560,
    openTabs: layout.prefs.openInspectorTabs,
    activeTab: layout.prefs.activeInspectorTab,
    workspaceId: "ws-1",
    target: {
      key: "agent:agent-1",
      worktreeId: "wt-1",
      taskId: "t-1",
      agentId: "agent-1",
      title: "审查",
    },
    targetBranch: "main",
    aliases: {},
    diffSidebarOpen: layout.prefs.diffSidebarOpen,
    diffSidebarWidth: layout.prefs.diffSidebarWidth,
    onChangeTab: inspector.selectTab,
    onCloseTab: inspector.closeTab,
    onOpenTab: inspector.openTab,
    onToggleDiffSidebar: inspector.toggleDiffSidebar,
    onCommitDiffSidebarWidth: inspector.commitDiffSidebarWidth,
    onCollapseDiffSidebar: inspector.collapseDiffSidebar,
    onResetDiffSidebarWidth: inspector.resetDiffSidebarWidth,
    onClose: () => layout.patchPrefs((p) => ({ ...p, rightPanelOpen: false })),
    onMutated: async () => {},
  });
}

function PreviewRaceHarness({
  api,
  layoutBox,
  sessionBox,
}: {
  readonly api: PreviewApi;
  readonly layoutBox: { current: LayoutPreferencesHandle | null };
  readonly sessionBox: { current: PreviewSessionHandle | null };
}) {
  const layout = useLayoutPreferences();
  const preview = usePreviewSession({
    workspaceId: "ws-1",
    active:
      layout.prefs.rightPanelOpen &&
      layout.prefs.openInspectorTabs.includes("preview") &&
      layout.prefs.activeInspectorTab === "preview",
    api,
  });
  const inspector = useInspectorPanelPrefs(layout, {
    onClosePreview: () => void preview.disconnect(),
  });
  layoutBox.current = layout;
  sessionBox.current = preview;
  return createElement(RightInspectorPanel, {
    open: layout.prefs.rightPanelOpen,
    width: 560,
    openTabs: layout.prefs.openInspectorTabs,
    activeTab: layout.prefs.activeInspectorTab,
    workspaceId: "ws-1",
    target: null,
    targetBranch: "main",
    aliases: {},
    previewTabContent: createElement(PreviewBrowserTab, { preview, hasWorkspace: true }),
    onChangeTab: inspector.selectTab,
    onCloseTab: inspector.closeTab,
    onOpenTab: inspector.openTab,
    onClose: () => layout.patchPrefs((p) => ({ ...p, rightPanelOpen: false })),
    onMutated: async () => {},
  });
}

function DirtyGuardHarness({
  api,
  dirtyCountBox,
  editorBox,
}: {
  readonly api: CodeEditorApi;
  readonly dirtyCountBox: { current: number };
  readonly editorBox: { current: CodeEditorHandle | null };
}) {
  const layout = useLayoutPreferences();
  const editor = useCodeEditor({
    workspaceId: "ws-1",
    sourceWorktreeId: null,
    openWorkspaceIds: ["ws-1"],
    api,
  });
  const inspector = useInspectorPanelPrefs(layout);
  editorBox.current = editor;
  useEffect(() => {
    dirtyCountBox.current = editor.totalDirtyCount;
  }, [dirtyCountBox, editor.totalDirtyCount]);

  const filesHandle: WorkspaceFilesHandle = {
    sourceWorktreeId: null,
    setSourceWorktreeId: () => {},
    rootLabel: "main",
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
  };

  return createElement(RightInspectorPanel, {
    open: layout.prefs.rightPanelOpen,
    width: 560,
    openTabs: layout.prefs.openInspectorTabs,
    activeTab: layout.prefs.activeInspectorTab,
    workspaceId: "ws-1",
    target: {
      key: "agent:agent-1",
      worktreeId: "wt-1",
      taskId: "t-1",
      agentId: "agent-1",
      title: "审查",
    },
    targetBranch: "main",
    aliases: {},
    diffSidebarOpen: layout.prefs.diffSidebarOpen,
    diffSidebarWidth: layout.prefs.diffSidebarWidth,
    filesTabContent: createElement(WorkspaceFilesTab, {
      files: filesHandle,
      editor,
      slots: [],
      aliases: {},
      fileTreeOpen: layout.prefs.fileTreeOpen,
      fileTreeWidth: layout.prefs.fileTreeWidth,
      onToggleFileTree: inspector.toggleFileTree,
      onCommitFileTreeWidth: inspector.commitFileTreeWidth,
      onCollapseFileTree: inspector.collapseFileTree,
      onResetFileTreeWidth: inspector.resetFileTreeWidth,
      onInsertToTerminal: () => {},
    }),
    onChangeTab: inspector.selectTab,
    onCloseTab: inspector.closeTab,
    onOpenTab: inspector.openTab,
    onToggleDiffSidebar: inspector.toggleDiffSidebar,
    onCommitDiffSidebarWidth: inspector.commitDiffSidebarWidth,
    onCollapseDiffSidebar: inspector.collapseDiffSidebar,
    onResetDiffSidebarWidth: inspector.resetDiffSidebarWidth,
    onClose: () => {},
    onMutated: async () => {},
  });
}

function EditorBatchHarness({
  initialTabs,
  onTabsChange,
}: {
  readonly initialTabs: readonly EditorTab[];
  readonly onTabsChange?: (tabs: readonly EditorTab[]) => void;
}) {
  const [tabs, setTabs] = useState(initialTabs);
  const [activeKey, setActiveKey] = useState<string | null>(initialTabs[0]?.key ?? null);
  const onCloseTab = useCallback(
    (key: string, force?: boolean) => {
      const target = tabs.find((t) => t.key === key);
      if (!target || target.saving || (!force && target.draftContent !== target.savedContent)) {
        return false;
      }
      const next = closeEditorTabsBatch(tabs, activeKey, new Set([key]));
      setTabs(next.tabs);
      setActiveKey(next.nextActiveKey);
      onTabsChange?.(next.tabs);
      return true;
    },
    [activeKey, onTabsChange, tabs],
  );
  return createElement(EditorTabBar, {
    tabs,
    activeTabKey: activeKey,
    onSelectTab: setActiveKey,
    onCloseTab,
    onCloseTabs: (keys, force) => {
      const req = new Set(keys);
      const closable = new Set<string>();
      const blocked: string[] = [];
      for (const tab of tabs) {
        if (!req.has(tab.key) || tab.saving) continue;
        if (!force && tab.draftContent !== tab.savedContent) blocked.push(tab.key);
        else closable.add(tab.key);
      }
      const next = closeEditorTabsBatch(tabs, activeKey, closable);
      setTabs(next.tabs);
      setActiveKey(next.nextActiveKey);
      onTabsChange?.(next.tabs);
      return blocked;
    },
  });
}

function PreviewFreeAndCardHarness({
  api,
  layoutBox,
}: {
  readonly api: PreviewApi;
  readonly layoutBox: { current: LayoutPreferencesHandle | null };
}) {
  const layout = useLayoutPreferences();
  const inspector = useInspectorPanelPrefs(layout);
  const preview = usePreviewSession({ workspaceId: "ws-1", active: true, api });
  layoutBox.current = layout;
  return createElement(
    "div",
    { style: { height: "800px", display: "flex", flexDirection: "column" } },
    createElement(PreviewBrowserTab, {
      preview,
      hasWorkspace: true,
      previewFreeSize: layout.prefs.previewFreeSize ?? undefined,
      designCardCollapsed: layout.prefs.designCardCollapsed,
      designCardHeight: layout.prefs.designCardHeight,
      onCommitPreviewFreeSize: inspector.commitPreviewFreeSize,
      onResetPreviewFreeSize: inspector.resetPreviewFreeSize,
      onToggleDesignCardCollapsed: inspector.toggleDesignCardCollapsed,
      onCommitDesignCardHeight: inspector.commitDesignCardHeight,
      onResetDesignCardHeight: inspector.resetDesignCardHeight,
    }),
  );
}

function seedPrefs(patch: Partial<LayoutPreferences>): void {
  window.localStorage.setItem(
    LAYOUT_PREFS_V2_KEY,
    JSON.stringify({ ...DEFAULT_LAYOUT_PREFS_V2, ...patch }),
  );
}

describe("Phase 3 dynamic inspector tabs, batch close, and subpanel resize/collapse", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("computes inspector tab state transitions, clamps freeform/card sizes, and selects editor batch keys", () => {
    expect(computeNextOpenedInspectorTabs(["files", "diff"], "files")).toEqual(["files", "diff"]);
    expect(computeNextOpenedInspectorTabs(["files"], "preview")).toEqual(["files", "preview"]);
    expect(getClosedInspectorTabs(["files", "preview"])).toEqual(["diff", "log"]);

    expect(computeNextClosedInspectorTabs(ALL_INSPECTOR_TABS, "diff", "diff")).toEqual({
      nextTabs: ["files", "log", "preview"],
      nextActiveTab: "log",
      closedAll: false,
    });
    expect(computeNextClosedInspectorTabs(["log"], "log", "log").closedAll).toBe(true);
    expect(clampDesignCardMaxHeight(800)).toBe(440);
    expect(clampPreviewFreeSize(100, 9999)).toEqual({ width: 280, height: 1600 });

    const [t0, t1, t2] = ["a.ts", "b.ts", "c.ts"].map((p) =>
      createTabFromPreview(makeFilePreview(p)),
    );
    expect(t0 && t1 && t2).toBeTruthy();
    if (!t0 || !t1 || !t2) return;
    const tabs = [t0, t1, t2];
    expect(selectBatchCloseKeys(tabs, t0.key, "others")).toEqual([t1.key, t2.key]);
    expect(selectBatchCloseKeys(tabs, t0.key, "right")).toEqual([t1.key, t2.key]);
    expect(selectBatchCloseKeys(tabs, t0.key, "all")).toHaveLength(3);
  });

  it("closes dynamic inspector tabs via × & middle-click, reopens via + menu, ignores Esc on menu, and collapses on last close", async () => {
    seedPrefs({ rightPanelOpen: true, activeInspectorTab: "files" });
    const layoutBox: { current: LayoutPreferencesHandle | null } = { current: null };
    const prefsBox: { current: InspectorPanelPrefs | null } = { current: null };
    await act(async () =>
      root.render(createElement(DynamicInspectorHarness, { layoutBox, prefsBox })),
    );

    // Close active "files" tab via × -> switches to neighbor "diff"
    const closeFiles = container.querySelector('button[aria-label="关闭 代码编辑"]');
    await act(async () => closeFiles?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(layoutBox.current?.prefs.openInspectorTabs).toEqual(["diff", "log", "preview"]);
    expect(layoutBox.current?.prefs.activeInspectorTab).toBe("diff");

    // Middle-click "log" tab button -> closes "log"
    const logBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "运行日志",
    );
    await act(async () =>
      logBtn?.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true })),
    );
    expect(layoutBox.current?.prefs.openInspectorTabs).toEqual(["diff", "preview"]);

    // Open + menu and dismiss with Escape -> menu closes, rightPanelOpen remains true
    const addBtn = container.querySelector('button[aria-label="添加检视页签"]');
    await act(async () => addBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-inspector-add-menu="true"]')).not.toBeNull();
    await act(async () =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(container.querySelector('[data-inspector-add-menu="true"]')).toBeNull();
    expect(layoutBox.current?.prefs.rightPanelOpen).toBe(true);

    // Reopen "代码编辑" from + menu
    await act(async () => addBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const reopenFiles = Array.from(container.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === "代码编辑",
    );
    await act(async () => reopenFiles?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(layoutBox.current?.prefs.openInspectorTabs).toEqual(["diff", "preview", "files"]);
    expect(layoutBox.current?.prefs.activeInspectorTab).toBe("files");

    // Close all remaining tabs -> rightPanelOpen becomes false
    for (const label of ["关闭 变更 Diff", "关闭 页面预览", "关闭 代码编辑"]) {
      const btn = container.querySelector(`button[aria-label="${label}"]`);
      await act(async () => btn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    }
    expect(layoutBox.current?.prefs.rightPanelOpen).toBe(false);
    expect(container.querySelector("aside")).toBeNull();
  });

  it("disconnects preview session on preview tab close and cleans up an in-flight connect() race", async () => {
    seedPrefs({ rightPanelOpen: true, activeInspectorTab: "preview" });
    let resolveConnect!: (s: PreviewSessionInfo) => void;
    const closeMock = vi.fn(async () => ({ session_id: "prev-late", closed: true }));
    const api: PreviewApi = {
      probePreviewPorts: vi.fn(async () => ({ ports: [] })),
      getPreviewCdpStatus: vi.fn(async () => ({
        available: false,
        browser_name: null,
        executable_path: null,
      })),
      listPreviewSessions: vi.fn(async () => []),
      createPreviewSession: vi.fn(
        () =>
          new Promise<PreviewSessionInfo>((resolve) => {
            resolveConnect = resolve;
          }),
      ),
      closePreviewSession: closeMock,
      createDesignNote: vi.fn(),
    };
    const layoutBox: { current: LayoutPreferencesHandle | null } = { current: null };
    const sessionBox: { current: PreviewSessionHandle | null } = { current: null };
    await act(async () =>
      root.render(createElement(PreviewRaceHarness, { api, layoutBox, sessionBox })),
    );

    const connectBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "连接",
    );
    await act(async () => connectBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(api.createPreviewSession).toHaveBeenCalledTimes(1);

    // Close "页面预览" tab BEFORE connect resolves
    const closePreview = container.querySelector('button[aria-label="关闭 页面预览"]');
    await act(async () => closePreview?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(layoutBox.current?.prefs.openInspectorTabs).not.toContain("preview");

    // In-flight connect resolves late -> must immediately close orphaned proxy session & stay null
    await act(async () => resolveConnect(makeSession("prev-late")));
    expect(closeMock).toHaveBeenCalledWith("ws-1", "prev-late");
    expect(sessionBox.current?.session).toBeNull();
  });

  it("preserves useCodeEditor dirty drafts & totalDirtyCount when closing and reopening files tab", async () => {
    seedPrefs({ rightPanelOpen: true, activeInspectorTab: "files" });
    const api: CodeEditorApi = {
      readWorkspaceFile: vi.fn(async (_wsId, relPath) => makeFilePreview(relPath)),
      writeWorkspaceFile: vi.fn(),
    };
    const dirtyCountBox = { current: 0 };
    const editorBox: { current: CodeEditorHandle | null } = { current: null };
    await act(async () =>
      root.render(createElement(DirtyGuardHarness, { api, dirtyCountBox, editorBox })),
    );

    await act(async () => editorBox.current?.openFile("src/keep.ts", null));
    await act(async () => {
      const key = editorBox.current?.activeTabKey;
      if (key) editorBox.current?.updateDraft(key, "unsaved edit\n");
    });
    expect(dirtyCountBox.current).toBe(1);

    // Close "代码编辑" tab -> view hides, but dirty count & in-memory draft remain intact
    const closeFiles = container.querySelector('button[aria-label="关闭 代码编辑"]');
    await act(async () => closeFiles?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(dirtyCountBox.current).toBe(1);
    expect(editorBox.current?.tabs[0]?.draftContent).toBe("unsaved edit\n");

    // Reopen via + menu -> dirty tab is still loaded
    const addBtn = container.querySelector('button[aria-label="添加检视页签"]');
    await act(async () => addBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const reopen = Array.from(container.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === "代码编辑",
    );
    await act(async () => reopen?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(editorBox.current?.activeTab?.draftContent).toBe("unsaved edit\n");
    expect(dirtyCountBox.current).toBe(1);
  });

  it("supports EditorTabBar middle-click close and batch close (others/right/all) with dirty & saving guards", async () => {
    const cleanA = createTabFromPreview(makeFilePreview("src/a.ts"));
    const dirtyB = updateTabDraft(
      [createTabFromPreview(makeFilePreview("src/b.ts"))],
      "__main__::src/b.ts",
      "// dirty b",
    )[0];
    if (!dirtyB) throw new Error("expected dirtyB");
    const cleanC = createTabFromPreview(makeFilePreview("src/c.ts"));
    const savingD = { ...createTabFromPreview(makeFilePreview("src/d.ts")), saving: true };

    let latest: readonly EditorTab[] = [];
    await act(async () =>
      root.render(
        createElement(EditorBatchHarness, {
          initialTabs: [cleanA, dirtyB, cleanC, savingD],
          onTabsChange: (t) => {
            latest = t;
          },
        }),
      ),
    );

    // Middle-click clean c.ts -> closes immediately
    const cTabBtn = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[2];
    await act(async () =>
      cTabBtn?.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true })),
    );
    expect(latest.map((t) => t.relPath)).toEqual(["src/a.ts", "src/b.ts", "src/d.ts"]);

    // Open batch menu -> "关闭全部" -> closes cleanA, prompts dirtyB, skips savingD
    const moreBtn = container.querySelector('button[aria-label="标签页批量关闭"]');
    await act(async () => moreBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const closeAllItem = Array.from(container.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === "关闭全部",
    );
    await act(async () => closeAllItem?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(latest.map((t) => t.relPath)).toEqual(["src/b.ts", "src/d.ts"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("b.ts");

    // Cancel preserves dirtyB, retry & confirm force-closes dirtyB while keeping savingD
    const cancelBtn = Array.from(container.querySelectorAll('[role="alert"] button')).find(
      (b) => b.textContent?.trim() === "取消",
    );
    await act(async () => cancelBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(latest.map((t) => t.relPath)).toEqual(["src/b.ts", "src/d.ts"]);

    await act(async () => moreBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const closeAll2 = Array.from(container.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === "关闭全部",
    );
    await act(async () => closeAll2?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const confirmBtn = Array.from(container.querySelectorAll('[role="alert"] button')).find(
      (b) => b.textContent?.trim() === "确认",
    );
    await act(async () => confirmBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(latest.map((t) => t.relPath)).toEqual(["src/d.ts"]);
  });

  it("resizes, snap-collapses, resets, and toggles file tree & diff file sidebars with persisted state", async () => {
    seedPrefs({ rightPanelOpen: true, activeInspectorTab: "files" });
    const api: CodeEditorApi = {
      readWorkspaceFile: vi.fn(async (_wsId, relPath) => makeFilePreview(relPath)),
      writeWorkspaceFile: vi.fn(),
    };
    const dirtyCountBox = { current: 0 };
    const editorBox: { current: CodeEditorHandle | null } = { current: null };
    await act(async () =>
      root.render(createElement(DirtyGuardHarness, { api, dirtyCountBox, editorBox })),
    );

    const treeSash = container.querySelector('hr[aria-label="调整文件树宽度"]') as HTMLElement;
    await act(async () => dragSashX(treeSash, 208, 280));
    expect(
      container.querySelector<HTMLElement>('[data-workspace-file-tree="true"]')?.style.width,
    ).toBe("280px");
    await act(async () => treeSash.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(
      container.querySelector<HTMLElement>('[data-workspace-file-tree="true"]')?.style.width,
    ).toBe("208px");
    await act(async () => dragSashX(treeSash, 208, 60));
    expect(container.querySelector('[data-workspace-file-tree="true"]')).toBeNull();

    const treeToggle = container.querySelector('[data-testid="toggle-file-tree"]');
    await act(async () => treeToggle?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-workspace-file-tree="true"]')).not.toBeNull();

    // Switch to Diff tab and test diff sidebar resize & collapse/expand
    const diffTabBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.startsWith("变更 Diff"),
    );
    await act(async () => diffTabBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const diffSash = container.querySelector('hr[aria-label="调整变更文件栏宽度"]') as HTMLElement;
    expect(diffSash).not.toBeNull();
    await act(async () => dragSashX(diffSash, 208, 290));
    expect(
      container.querySelector<HTMLElement>('[data-diff-file-sidebar="true"]')?.style.width,
    ).toBe("290px");
    const collapseDiff = container.querySelector('button[aria-label="折叠变更文件栏"]');
    await act(async () => collapseDiff?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-diff-file-sidebar="true"]')).toBeNull();
    const expandDiff = container.querySelector('[data-testid="expand-diff-sidebar"]');
    await act(async () => expandDiff?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-diff-file-sidebar="true"]')).not.toBeNull();
  });

  it("supports preview secondary bar toggle, freeform W×H resize handles, and DesignSelectionCard height resize & collapse", async () => {
    const api: PreviewApi = {
      probePreviewPorts: vi.fn(async () => ({ ports: [] })),
      getPreviewCdpStatus: vi.fn(async () => ({
        available: false,
        browser_name: null,
        executable_path: null,
      })),
      listPreviewSessions: vi.fn(async () => []),
      createPreviewSession: vi.fn(async () => makeSession("prev-free")),
      closePreviewSession: vi.fn(async () => ({ session_id: "prev-free", closed: true })),
      createDesignNote: vi.fn(),
    };
    const layoutBox: { current: LayoutPreferencesHandle | null } = { current: null };
    await act(async () =>
      root.render(createElement(PreviewFreeAndCardHarness, { api, layoutBox })),
    );

    const toggleSec = container.querySelector('[data-testid="toggle-preview-secondary"]');
    expect(container.querySelector('[data-preview-secondary-bar="true"]')).not.toBeNull();
    await act(async () => toggleSec?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-preview-secondary-bar="true"]')).toBeNull();
    await act(async () => toggleSec?.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    const connectBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "连接",
    );
    await act(async () => connectBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    const freeBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "自由",
    );
    await act(async () => freeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-freeform-badge="true"]')?.textContent).toBe(
      "1024 × 720 px",
    );

    const rightEdge = container.querySelector('[data-freeform-handle="right"]') as HTMLElement;
    await act(async () => dragSashX(rightEdge, 1024, 1180));
    const bottomEdge = container.querySelector('[data-freeform-handle="bottom"]') as HTMLElement;
    await act(async () => dragSashY(bottomEdge, 720, 820));
    expect(layoutBox.current?.prefs.previewFreeSize).toEqual({ width: 1180, height: 820 });
    expect(container.querySelector('[data-freeform-badge="true"]')?.textContent).toBe(
      "1180 × 820 px",
    );

    // Simulate Design Mode element selection and test DesignSelectionCard resize + collapse
    const iframe = container.querySelector("iframe");
    if (iframe) {
      Object.defineProperty(iframe, "contentWindow", {
        configurable: true,
        value: { postMessage: vi.fn() },
      });
    }
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49300",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "tok-p3",
            type: "element_selected",
            selection: makeSelection(),
          },
        }),
      ),
    );

    const cardSash = container.querySelector(
      'hr[aria-label="调整 Design Mode 卡片高度"]',
    ) as HTMLElement;
    await act(async () => dragSashY(cardSash, 500, 420));
    expect(layoutBox.current?.prefs.designCardHeight).toBe(320);

    const collapseCard = container.querySelector('[data-testid="toggle-design-card-collapse"]');
    await act(async () => collapseCard?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(layoutBox.current?.prefs.designCardCollapsed).toBe(true);
    expect(container.querySelector('[data-design-card-collapsed="true"]')).not.toBeNull();
  });
});
