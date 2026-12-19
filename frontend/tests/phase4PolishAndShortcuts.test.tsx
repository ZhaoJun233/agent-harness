// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Terminal } from "@xterm/xterm";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceMenu } from "../src/components/AppearanceMenu";
import { EditorTabBar } from "../src/components/EditorTabBar";
import { InspectorHeader } from "../src/components/InspectorHeader";
import { TerminalPane } from "../src/components/TerminalPane";
import { Toolbar } from "../src/components/Toolbar";
import { WorkspaceFilesTab } from "../src/components/WorkspaceFilesTab";
import {
  createTabFromPreview,
  makeEditorTabKey,
  updateTabDraft,
} from "../src/hooks/editorTabsState";
import { attachSmartKeyHandler } from "../src/hooks/terminalFit";
import { useLayoutPreferences } from "../src/hooks/useLayoutPreferences";
import type { ThemePreferenceState } from "../src/hooks/useThemePreference";
import { useWorkbenchPaneLayout } from "../src/hooks/useWorkbenchPaneLayout";
import { useWorkbenchShortcuts } from "../src/hooks/useWorkbenchShortcuts";
import type { WorkspaceFilesHandle } from "../src/hooks/useWorkspaceFiles";
import type { AgentSlotState, CliPresetStatus } from "../src/types/protocol";
import type { WorkspaceFilePreviewResponse } from "../src/types/requests";
import { WARM_DARK_XTERM_THEME } from "../src/types/terminalThemes";

vi.mock("../src/hooks/useAgentTerminal", () => ({
  useAgentTerminal: () => ({
    containerRef: { current: null },
    wsStatus: "open",
    hasOutput: false,
    clearTerminal: vi.fn(),
  }),
}));

vi.mock("../src/components/CodeMirrorSurface", () => ({
  default: (props: { readonly value: string }) =>
    createElement(
      "div",
      { className: "cm-editor" },
      createElement("div", { className: "cm-content", contentEditable: true }, props.value),
    ),
}));

function makeThemeStub(): {
  readonly theme: ThemePreferenceState;
  readonly spies: {
    readonly setThemeMode: ReturnType<typeof vi.fn>;
    readonly setTerminalForceDark: ReturnType<typeof vi.fn>;
  };
} {
  const setThemeMode = vi.fn();
  const setTerminalForceDark = vi.fn();
  return {
    spies: { setThemeMode, setTerminalForceDark },
    theme: {
      themeMode: "dark",
      resolvedTheme: "dark",
      terminalForceDark: false,
      xtermTheme: WARM_DARK_XTERM_THEME,
      setThemeMode,
      setTerminalForceDark,
      cycleTheme: vi.fn(),
    },
  };
}

function makeFilePreview(relPath: string): WorkspaceFilePreviewResponse {
  return {
    rel_path: relPath,
    worktree_id: null,
    size: 32,
    line_count: 2,
    is_binary: false,
    redacted: false,
    truncated: false,
    language_hint: "typescript",
    content: "export const value = 1;\n",
    etag: `etag-${relPath}`,
    mtime_ns: 1000,
    editable: true,
    readonly_reason: null,
  };
}

function PaneMaximizeHarness({
  paneRef,
}: {
  readonly paneRef: { current: ReturnType<typeof useWorkbenchPaneLayout> | null };
}) {
  const layout = useLayoutPreferences();
  const pane = useWorkbenchPaneLayout(layout);
  const [designSelected, setDesignSelected] = useState(true);
  paneRef.current = pane;

  useWorkbenchShortcuts({
    hasOpenContextMenu: false,
    isRenaming: false,
    hasNonSecurityModal: false,
    isRightPanelOpen: layout.prefs.rightPanelOpen,
    hasDesignSelection: designSelected,
    onToggleSidebar: pane.toggleSidebar,
    onToggleTerminal: pane.toggleTerminal,
    onToggleRightPanel: pane.toggleRightPanel,
    onToggleMaximizeRegion: pane.toggleMaximizeRegion,
    onClearDesignSelection: () => setDesignSelected(false),
    onCycleTheme: () => {},
    onStartRenameFocused: () => {},
    onCloseContextMenu: () => {},
    onCancelRename: () => {},
    onCloseModals: () => {},
  });

  return createElement(
    "div",
    null,
    createElement("div", { "data-design-selected": String(designSelected) }),
    createElement("div", { "data-sidebar-open": String(layout.prefs.sidebarOpen) }),
    createElement("div", { "data-terminal-open": String(layout.prefs.terminalOpen) }),
    createElement("div", { "data-right-open": String(layout.prefs.rightPanelOpen) }),
    createElement(
      "div",
      { "data-right-inspector": "true" },
      createElement(
        "div",
        { className: "cm-editor" },
        createElement("div", { id: "cm-focus", className: "cm-content", tabIndex: 0 }),
      ),
    ),
  );
}

describe("phase4PolishAndShortcuts", () => {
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

  it("renders hairline TerminalPane without rounded-xl card and switches 2px top focus accent", async () => {
    const slot: AgentSlotState = {
      agent_id: "agent-1",
      status: "IDLE",
      pid: null,
      current_task_id: null,
      preset_id: "shell",
      worktree_id: null,
      worktree_path: null,
      last_error: null,
    };

    await act(async () =>
      root.render(
        createElement(TerminalPane, {
          workspaceId: "ws-1",
          slot,
          isFocused: true,
          isExpanded: false,
          editing: false,
          busy: false,
          canStart: true,
          xtermTheme: WARM_DARK_XTERM_THEME,
          fontSize: 13,
          onFocus: vi.fn(),
          onToggleExpand: vi.fn(),
          onStartRename: vi.fn(),
          onCommitRename: vi.fn(),
          onCancelRename: vi.fn(),
          onRegisterWriter: vi.fn(),
          onStartManual: vi.fn(),
          onKill: vi.fn(),
          onInspect: vi.fn(),
        }),
      ),
    );

    const section = container.querySelector("section");
    const accent = container.querySelector('[data-focus-accent="true"]');
    expect(section?.className).not.toContain("rounded-xl");
    expect(section?.getAttribute("data-focused")).toBe("true");
    expect(accent?.className).toContain("bg-[var(--state-running)]");

    await act(async () =>
      root.render(
        createElement(TerminalPane, {
          workspaceId: "ws-1",
          slot,
          isFocused: false,
          isExpanded: false,
          editing: false,
          busy: false,
          canStart: true,
          xtermTheme: WARM_DARK_XTERM_THEME,
          fontSize: 13,
          onFocus: vi.fn(),
          onToggleExpand: vi.fn(),
          onStartRename: vi.fn(),
          onCommitRename: vi.fn(),
          onCancelRename: vi.fn(),
          onRegisterWriter: vi.fn(),
          onStartManual: vi.fn(),
          onKill: vi.fn(),
          onInspect: vi.fn(),
        }),
      ),
    );

    expect(section?.getAttribute("data-focused")).toBe("false");
    expect(accent?.className).toContain("bg-transparent");
  });

  it("controls 3-state theme, terminal force-dark, layout reset, and Esc dismissal in AppearanceMenu", async () => {
    const { theme, spies } = makeThemeStub();
    const onResetLayout = vi.fn();

    await act(async () => root.render(createElement(AppearanceMenu, { theme, onResetLayout })));

    const trigger = container.querySelector('button[aria-label="外观与布局"]');
    await act(async () => trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-appearance-menu="true"]')).not.toBeNull();

    const lightBtn = container.querySelector('button[aria-label="切换至浅色主题"]');
    const forceDarkBtn = container.querySelector('button[role="menuitemcheckbox"]');
    await act(async () => lightBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(async () => forceDarkBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(spies.setThemeMode).toHaveBeenCalledWith("light");
    expect(spies.setTerminalForceDark).toHaveBeenCalledWith(true);

    const resetBtn = container.querySelector('[data-testid="reset-layout-btn"]');
    await act(async () => resetBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onResetLayout).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-appearance-menu="true"]')).toBeNull();

    // Open again and dismiss with Esc
    await act(async () => trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector('[data-appearance-menu="true"]')).not.toBeNull();
    await act(async () =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(container.querySelector('[data-appearance-menu="true"]')).toBeNull();
  });

  it("removes 1/2/3/4屏 wall from Toolbar and replaces it with compact select + region switches", async () => {
    const { theme } = makeThemeStub();
    const presets: readonly CliPresetStatus[] = [
      {
        preset_id: "shell",
        label: "Shell",
        executable: "pwsh",
        available: true,
        resolved_path: null,
      },
    ];
    const onPaneCountChange = vi.fn();

    await act(async () =>
      root.render(
        createElement(Toolbar, {
          workspace: null,
          workspaces: [],
          recentWorkspaces: [],
          backgroundApprovals: [],
          presets,
          selectedPreset: "shell",
          selectedPresetAvailable: true,
          customCmd: "",
          paneCount: 2,
          minPaneCount: 1,
          activeSlotCount: 0,
          autoFix: true,
          orchestratorRunning: false,
          hasActiveWork: false,
          wsStatus: "open",
          hasAnyBusy: false,
          openingWorkspace: false,
          stoppingOrchestrator: false,
          sidebarOpen: true,
          terminalOpen: true,
          rightPanelOpen: true,
          theme,
          onResetLayout: vi.fn(),
          onToggleSidebar: vi.fn(),
          onToggleTerminal: vi.fn(),
          onToggleRightPanel: vi.fn(),
          onSelectPreset: vi.fn(),
          onCustomCmdChange: vi.fn(),
          onPaneCountChange,
          onAutoFixChange: vi.fn(),
          onFocusWorkspace: vi.fn(),
          onFocusApproval: vi.fn(),
          onOpenWorkspace: vi.fn(),
          onOpenPicker: vi.fn(),
          onStartAll: vi.fn(),
          onStopAll: vi.fn(),
        }),
      ),
    );

    const buttonTexts = Array.from(container.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttonTexts).not.toContain("1屏");
    expect(buttonTexts).not.toContain("4屏");

    const select = container.querySelector<HTMLButtonElement>(
      '[data-borderless-select="true"][aria-label="并发槽位数"]',
    );
    expect(select).not.toBeNull();
    await act(async () => select?.click());
    const opt3 = document.body.querySelector<HTMLButtonElement>(
      '[role="option"][data-option-value="3"]',
    );
    await act(async () => opt3?.click());
    expect(onPaneCountChange).toHaveBeenCalledWith(3);
    expect(container.querySelector('button[aria-label="外观与布局"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="切换终端画布 (Ctrl+`)"]')).not.toBeNull();
  });

  it("merges InspectorHeader + tabs and unifies WorkspaceFilesTab + EditorHeaderBar to single lines", async () => {
    const cleanTab = createTabFromPreview(makeFilePreview("src/index.ts"));
    const dirtyTab = updateTabDraft(
      [createTabFromPreview(makeFilePreview("src/dirty.ts"))],
      makeEditorTabKey(null, "src/dirty.ts"),
      "export const changed = true;\n",
    )[0];
    const filesHandle: WorkspaceFilesHandle = {
      sourceWorktreeId: null,
      setSourceWorktreeId: vi.fn(),
      rootLabel: "main",
      entriesByDir: { "": [] },
      expandedDirs: new Set(),
      selectedRelPath: null,
      treeLoading: false,
      preview: null,
      previewLoading: false,
      error: null,
      toggleDir: vi.fn(),
      selectFile: vi.fn(),
      refreshRoot: vi.fn(),
    };

    await act(async () =>
      root.render(
        createElement(
          "div",
          null,
          createElement(InspectorHeader, {
            openTabs: ["files", "diff"],
            activeTab: "files",
            diffFileCount: 1,
            hasWorktree: true,
            hasTask: true,
            hasLogWarning: false,
            target: {
              key: "agent:agent-1",
              worktreeId: "wt-1",
              taskId: "t-1",
              agentId: "agent-1",
              taskStatus: "COMPLETED",
              title: "实现页签合并",
            },
            aliases: { "agent-1": "前端助手" },
            activeWorktreeId: "wt-1",
            baseCommit: "abcdef1234",
            busy: false,
            wideView: false,
            onChangeTab: vi.fn(),
            onCloseTab: vi.fn(),
            onOpenTab: vi.fn(),
            onToggleWideView: vi.fn(),
            onReload: vi.fn(),
            onClose: vi.fn(),
          }),
          createElement(WorkspaceFilesTab, {
            files: filesHandle,
            editor: {
              workspaceId: "ws-1",
              tabs: dirtyTab ? [cleanTab, dirtyTab] : [cleanTab],
              activeTabKey: cleanTab.key,
              activeTab: cleanTab,
              totalDirtyCount: 1,
              loadingKey: null,
              error: null,
              closing: false,
              openFile: vi.fn(async () => {}),
              selectTab: vi.fn(),
              updateDraft: vi.fn(),
              saveTab: vi.fn(async () => true),
              reloadTab: vi.fn(async () => {}),
              closeTab: vi.fn(() => true),
              closeTabs: vi.fn(() => []),
              tabsFor: () => [],
              guardClose: vi.fn(async () => {}),
            },
            slots: [],
            aliases: {},
            onInsertToTerminal: vi.fn(),
          }),
        ),
      ),
    );

    const header = container.querySelector('[data-inspector-header="true"]');
    expect(header?.textContent).toContain("代码编辑");
    expect(header?.textContent).toContain("前端助手 (agent-1)");
    expect(header?.textContent).toContain("宽视图");

    const editorBar = container.querySelector('[data-editor-toolbar="true"]');
    expect(editorBar?.querySelector('[data-testid="toggle-file-tree"]')).not.toBeNull();
    expect(
      editorBar?.querySelector('[data-borderless-select="true"][aria-label="切换文件预览源"]'),
    ).not.toBeNull();
    expect(editorBar?.textContent).toContain("src/index.ts");
    expect(editorBar?.textContent).toContain("保存 (Ctrl+S)");
  });

  it("handles Q9 maximize/restore, active editor tab close signal, Esc isolation, and xterm pass-through", async () => {
    const paneRef: { current: ReturnType<typeof useWorkbenchPaneLayout> | null } = {
      current: null,
    };
    await act(async () => root.render(createElement(PaneMaximizeHarness, { paneRef })));
    await act(async () => paneRef.current?.openInspectorSurface("files"));

    // Esc clears Design selection but keeps rightPanelOpen true
    await act(async () =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(container.querySelector('[data-design-selected="false"]')).not.toBeNull();
    expect(container.querySelector('[data-right-open="true"]')).not.toBeNull();

    // Ctrl+Shift+F from CodeMirror inside right inspector maximizes inspector, then restores
    const cmFocus = container.querySelector<HTMLElement>("#cm-focus");
    await act(async () => {
      cmFocus?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-sidebar-open="false"]')).not.toBeNull();
    expect(container.querySelector('[data-terminal-open="false"]')).not.toBeNull();
    expect(container.querySelector('[data-right-open="true"]')).not.toBeNull();

    await act(async () => {
      cmFocus?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-sidebar-open="true"]')).not.toBeNull();
    expect(container.querySelector('[data-terminal-open="true"]')).not.toBeNull();
    expect(container.querySelector('[data-right-open="true"]')).not.toBeNull();

    // closeActiveSignal closes clean active tab and prompts confirm on dirty active tab
    const cleanTab = createTabFromPreview(makeFilePreview("src/clean.ts"));
    const dirtyTab = updateTabDraft(
      [createTabFromPreview(makeFilePreview("src/dirty.ts"))],
      makeEditorTabKey(null, "src/dirty.ts"),
      "dirty\n",
    )[0];
    const onCloseTabs = vi.fn(() => (dirtyTab ? [dirtyTab.key] : []));

    if (dirtyTab) {
      await act(async () =>
        root.render(
          createElement(EditorTabBar, {
            tabs: [cleanTab, dirtyTab],
            activeTabKey: dirtyTab.key,
            closeActiveSignal: 0,
            onSelectTab: vi.fn(),
            onCloseTab: vi.fn(() => false),
            onCloseTabs,
          }),
        ),
      );
      await act(async () =>
        root.render(
          createElement(EditorTabBar, {
            tabs: [cleanTab, dirtyTab],
            activeTabKey: dirtyTab.key,
            closeActiveSignal: 1,
            onSelectTab: vi.fn(),
            onCloseTab: vi.fn(() => false),
            onCloseTabs,
          }),
        ),
      );
      expect(onCloseTabs).toHaveBeenCalledWith([dirtyTab.key], false);
      expect(container.textContent).toContain("放弃 dirty.ts 的未保存修改？");
    }

    // xterm custom key handler returns false for Ctrl+Shift+F and Ctrl+Shift+W
    let registeredHandler: ((ev: KeyboardEvent) => boolean) | undefined;
    const fakeTerm = {
      attachCustomKeyEventHandler: (fn: (ev: KeyboardEvent) => boolean) => {
        registeredHandler = fn;
      },
      hasSelection: () => false,
    } as unknown as Terminal;
    attachSmartKeyHandler(fakeTerm, () => true);
    expect(
      registeredHandler?.(
        new KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
    expect(
      registeredHandler?.(
        new KeyboardEvent("keydown", { key: "W", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
  });

  it("syncs Tauri splash backgroundColor and index.css explicit transition tokens", () => {
    const tauriConf = JSON.parse(
      readFileSync(resolve(process.cwd(), "..", "src-tauri", "tauri.conf.json"), "utf8"),
    ) as {
      readonly app: { readonly windows: ReadonlyArray<{ readonly backgroundColor?: string }> };
    };
    expect(tauriConf.app.windows[0]?.backgroundColor).toBe("#141210");

    const css = readFileSync(resolve(process.cwd(), "src", "index.css"), "utf8");
    expect(css).toContain("--dur-ui: 160ms;");
    expect(css).toContain("--ease-snappy: cubic-bezier(0.22, 1, 0.36, 1);");
    expect(css).toContain("@utility ui-transition");
  });
});
