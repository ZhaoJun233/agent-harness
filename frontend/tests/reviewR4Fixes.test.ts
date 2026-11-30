// @vitest-environment happy-dom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloseConfirmModal } from "../src/components/CloseConfirmModal";
import { CodeEditorPane } from "../src/components/CodeEditorPane";
import { DesignCdpToggle } from "../src/components/DesignCdpToggle";
import { DesignSelectionCard } from "../src/components/DesignSelectionCard";
import { PreviewBrowserTab } from "../src/components/PreviewBrowserTab";
import { Toolbar } from "../src/components/Toolbar";
import { makeEditorTabKey } from "../src/hooks/editorTabsState";
import { shouldInterceptCloseRequest } from "../src/hooks/useCloseGuard";
import {
  type CodeEditorApi,
  type CodeEditorHandle,
  useCodeEditor,
} from "../src/hooks/useCodeEditor";
import {
  computeEffectiveRightPanelMax,
  resolveEffectiveRightPanelWidth,
} from "../src/hooks/useLayoutPreferences";
import {
  applyWorkspaceHydration,
  applyWorkspacesSnapshot,
  collectWorkspacesNeedingHydrate,
  EMPTY_MULTI_WORKSPACE_STORE,
  selectBackgroundApprovals,
} from "../src/hooks/useMultiWorkspaceState";
import { type PreviewApi, usePreviewSession } from "../src/hooks/usePreviewSession";
import { useWorkbenchSessionPrefs } from "../src/hooks/useWorkbenchSessionPrefs";
import {
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  type DesignNoteResponse,
  MAX_DESIGN_USER_NOTE_LEN,
  type PreviewSessionInfo,
  parseBridgeMessage,
  toCreateDesignNoteRequest,
} from "../src/types/designMode";
import type { WorkspaceFilePreviewResponse } from "../src/types/requests";
import { WARM_DARK_XTERM_THEME } from "../src/types/terminalThemes";
import type { WorkspacesSnapshotResponse } from "../src/types/workspaces";

const cmLifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));

vi.mock("../src/components/CodeMirrorSurface", () => ({
  default: (props: { readonly value: string; readonly docKey: string }) => {
    useEffect(() => {
      cmLifecycle.mounts += 1;
      return () => {
        cmLifecycle.unmounts += 1;
      };
    }, []);
    return createElement(
      "div",
      { "data-testid": "mock-cm", "data-doc": props.docKey },
      props.value,
    );
  },
}));

function makePreviewFile(
  overrides: Partial<WorkspaceFilePreviewResponse> = {},
): WorkspaceFilePreviewResponse {
  return {
    rel_path: "README.md",
    worktree_id: null,
    size: 16,
    line_count: 1,
    is_binary: false,
    redacted: false,
    truncated: false,
    language_hint: "markdown",
    content: "# Hello\n",
    etag: "etag-1",
    mtime_ns: 100,
    editable: true,
    readonly_reason: null,
    ...overrides,
  };
}

function makeSelection(overrides: Partial<DesignElementSelection> = {}): DesignElementSelection {
  return {
    pageUrl: "http://127.0.0.1:5173/page",
    viewport: { width: 1280, height: 720 },
    selector: "#cta",
    tagName: "button",
    outerHtml: "<button id='cta'>Go</button>",
    computedStyles: { color: "rgb(0, 0, 0)" },
    boundingRect: { x: 10, y: 20, width: 100, height: 40 },
    textSummary: "Go",
    sourceHint: null,
    breadcrumbs: ["main", "button#cta"],
    hasParent: true,
    hasChild: false,
    consoleErrors: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    session_id: "prev-r4",
    workspace_id: "ws-1",
    target_url: "http://127.0.0.1:5173",
    proxy_origin: "http://127.0.0.1:49300",
    proxy_url: "http://127.0.0.1:49300/?__harness_preview_token=tok-r4",
    session_token: "tok-r4",
    created_at: "2026-11-29T12:00:00Z",
    ...overrides,
  };
}

function makeNoteRes(): DesignNoteResponse {
  return {
    note_id: "note-r4",
    rel_path: ".harness/design-notes/note-r4.md",
    terminal_prompt: "请处理 @.harness/design-notes/note-r4.md",
    task_title: "调整 CTA",
    task_prompt: "参考 @.harness/design-notes/note-r4.md",
    screenshot_rel_path: null,
    cdp_console_errors: [],
    cdp_network_errors: [],
    capture_status: "skipped",
    capture_warning: null,
  };
}

function makeMockPreviewApi(overrides: Partial<PreviewApi> = {}): PreviewApi {
  return {
    probePreviewPorts: vi.fn(async () => ({ ports: [] })),
    getPreviewCdpStatus: vi.fn(async () => ({
      available: true,
      browser_name: "Chrome",
      executable_path: "/usr/bin/chrome",
    })),
    listPreviewSessions: vi.fn(async () => []),
    createPreviewSession: vi.fn(async () => makeSession()),
    closePreviewSession: vi.fn(async () => ({ session_id: "prev-r4", closed: true })),
    createDesignNote: vi.fn(async () => makeNoteRes()),
    ...overrides,
  };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function SessionPrefsHarness(props: {
  readonly isRunning: (wsId: string, agentId: string) => boolean;
  readonly box: { current: ReturnType<typeof useWorkbenchSessionPrefs> | null };
}) {
  props.box.current = useWorkbenchSessionPrefs([], "ws-1", props.isRunning);
  return null;
}

function BucketedEditorHarness(props: {
  readonly workspaceId: string | null;
  readonly openWorkspaceIds: readonly string[];
  readonly api: CodeEditorApi;
  readonly box: { current: CodeEditorHandle | null };
}) {
  const editor = useCodeEditor({
    workspaceId: props.workspaceId,
    sourceWorktreeId: null,
    openWorkspaceIds: props.openWorkspaceIds,
    api: props.api,
  });
  props.box.current = editor;
  return createElement(CodeEditorPane, { editor, slots: [], aliases: {} });
}

function PreviewR4Harness(props: {
  readonly active: boolean;
  readonly api: PreviewApi;
  readonly previewBox?: { current: ReturnType<typeof usePreviewSession> | null };
}) {
  const preview = usePreviewSession({ workspaceId: "ws-1", active: props.active, api: props.api });
  if (props.previewBox) props.previewBox.current = preview;
  return createElement(PreviewBrowserTab, { preview, hasWorkspace: true });
}

describe("Review R4 regression fixes (H4-1 .. H4-11)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    cmLifecycle.mounts = 0;
    cmLifecycle.unmounts = 0;
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("H4-11: Toolbar header uses overflow-visible and rightPanelWidth clamps on resize preserving >=320px center", async () => {
    await act(async () => {
      root.render(
        createElement(Toolbar, {
          workspace: null,
          workspaces: [],
          recentWorkspaces: [],
          backgroundApprovals: [],
          presets: [],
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
          rightPanelOpen: true,
          theme: {
            themeMode: "dark",
            resolvedTheme: "dark",
            terminalForceDark: true,
            xtermTheme: WARM_DARK_XTERM_THEME,
            setThemeMode: () => {},
            cycleTheme: () => {},
            setTerminalForceDark: () => {},
          },
          onToggleSidebar: () => {},
          onToggleRightPanel: () => {},
          onSelectPreset: () => {},
          onCustomCmdChange: () => {},
          onPaneCountChange: () => {},
          onAutoFixChange: () => {},
          onFocusWorkspace: () => {},
          onFocusApproval: () => {},
          onOpenWorkspace: () => {},
          onOpenPicker: () => {},
          onStartAll: () => {},
          onStopAll: () => {},
        }),
      );
    });
    const header = container.querySelector("header");
    expect(header?.className).toContain("overflow-visible");
    expect(header?.className).not.toContain("overflow-hidden");

    // 1280px viewport, 280px sidebar open -> max right = min(960, 1280 - 280 - 320) = 680
    expect(computeEffectiveRightPanelMax(1280, 280)).toBe(680);
    expect(
      resolveEffectiveRightPanelWidth(1280, false, {
        sidebarOpen: true,
        sidebarWidth: 280,
        rightPanelWidth: 920,
      }),
    ).toBe(680);
    // wideInspector collapses sidebar -> max right = min(960, 1280 - 320) = 960; 62% of 1280 = 794
    expect(
      resolveEffectiveRightPanelWidth(1280, true, {
        sidebarOpen: true,
        sidebarWidth: 280,
        rightPanelWidth: 440,
      }),
    ).toBe(794);
    // narrow window still clamps cleanly without negative or min>max
    expect(computeEffectiveRightPanelMax(700, 280)).toBe(300);
  });

  it("H4-5 & H4-6: setFocusedAgentId clears expandedAgentId and insertSnippetToTerminal routes to latest running agent", async () => {
    const runningMap = new Map<string, boolean>([
      ["ws-1:agent-1", true],
      ["ws-1:agent-2", true],
      ["ws-1:agent-3", false],
    ]);
    const prefsBox: { current: ReturnType<typeof useWorkbenchSessionPrefs> | null } = {
      current: null,
    };
    const isRunning = (wsId: string, agentId: string) =>
      Boolean(runningMap.get(`${wsId}:${agentId}`));
    await act(async () =>
      root.render(createElement(SessionPrefsHarness, { isRunning, box: prefsBox })),
    );
    const writer1 = vi.fn();
    const writer2 = vi.fn();
    const writer3 = vi.fn();
    prefsBox.current?.registerWriter("ws-1:agent-1", writer1);
    prefsBox.current?.registerWriter("ws-1:agent-2", writer2);
    prefsBox.current?.registerWriter("ws-1:agent-3", writer3);

    const earlyInsert = prefsBox.current?.insertSnippetToTerminal;
    await act(async () => {
      prefsBox.current?.toggleExpandPane("agent-1");
    });
    expect(prefsBox.current?.expandedAgentId).toBe("agent-1");

    await act(async () => {
      prefsBox.current?.setFocusedAgentId("agent-2");
    });
    expect(prefsBox.current?.focusedAgentId).toBe("agent-2");
    expect(prefsBox.current?.expandedAgentId).toBeNull();

    // Even calling the early captured callback routes to latest focused agent-2
    expect(earlyInsert?.("hello-latest")).toBe(true);
    expect(writer1).not.toHaveBeenCalled();
    expect(writer2).toHaveBeenCalledWith("hello-latest");

    // Switching to non-running agent-3 returns false without writing
    await act(async () => {
      prefsBox.current?.setFocusedAgentId("agent-3");
    });
    expect(earlyInsert?.("blocked")).toBe(false);
    expect(writer3).not.toHaveBeenCalled();
  });

  it("H4-4: useCloseGuard intercepts dirty tabs and CloseConfirmModal displays unsaved count", async () => {
    expect(shouldInterceptCloseRequest(false, false, false, 0)).toBe(false);
    expect(shouldInterceptCloseRequest(false, false, false, 2)).toBe(true);
    expect(shouldInterceptCloseRequest(true, false, false, 2)).toBe(false);

    await act(async () => {
      root.render(
        createElement(CloseConfirmModal, {
          open: true,
          busy: false,
          activeWorkspaces: [],
          dirtyTabCount: 3,
          onCancel: () => {},
          onConfirmForceClose: async () => {},
        }),
      );
    });
    expect(container.textContent).toContain("仍有未保存的编辑文件");
    expect(container.querySelector('[data-close-dirty-summary="true"]')?.textContent).toContain(
      "3 个文件",
    );
    expect(container.textContent).toContain("放弃修改并退出");
  });

  it("H4-7 & H4-8: buckets tabs per workspace, preserves CodeMirror across MD preview, and guards saving tabs", async () => {
    const readMock = vi.fn<CodeEditorApi["readWorkspaceFile"]>();
    const writeMock = vi.fn<CodeEditorApi["writeWorkspaceFile"]>();
    const api: CodeEditorApi = { readWorkspaceFile: readMock, writeWorkspaceFile: writeMock };
    const box: { current: CodeEditorHandle | null } = { current: null };

    await act(async () =>
      root.render(
        createElement(BucketedEditorHarness, {
          workspaceId: "ws-a",
          openWorkspaceIds: ["ws-a", "ws-b"],
          api,
          box,
        }),
      ),
    );
    readMock.mockResolvedValueOnce(
      makePreviewFile({ rel_path: "README.md", content: "# Draft\n" }),
    );
    await act(async () => {
      await box.current?.openFile("README.md", null);
    });
    const key = makeEditorTabKey(null, "README.md");
    await act(async () => {
      box.current?.updateDraft(key, "# Unsaved edit\n");
    });
    expect(box.current?.totalDirtyCount).toBe(1);

    // Toggle Markdown preview -> CodeMirror stays mounted with hidden class (no unmount)
    expect(cmLifecycle.mounts).toBe(1);
    const mdToggle = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "排版",
    );
    await act(async () => {
      mdToggle?.click();
    });
    expect(cmLifecycle.unmounts).toBe(0);
    expect(container.querySelector('[data-testid="codemirror-host-wrapper"]')?.className).toContain(
      "hidden",
    );
    const editToggle = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "编辑",
    );
    await act(async () => {
      editToggle?.click();
    });
    expect(cmLifecycle.mounts).toBe(1);
    expect(cmLifecycle.unmounts).toBe(0);

    // Switch to ws-b and back to ws-a -> draft preserved & totalDirtyCount stays 1
    await act(async () =>
      root.render(
        createElement(BucketedEditorHarness, {
          workspaceId: "ws-b",
          openWorkspaceIds: ["ws-a", "ws-b"],
          api,
          box,
        }),
      ),
    );
    expect(box.current?.tabs).toHaveLength(0);
    expect(box.current?.totalDirtyCount).toBe(1);

    await act(async () =>
      root.render(
        createElement(BucketedEditorHarness, {
          workspaceId: "ws-a",
          openWorkspaceIds: ["ws-a", "ws-b"],
          api,
          box,
        }),
      ),
    );
    expect(box.current?.activeTab?.draftContent).toBe("# Unsaved edit\n");

    // H4-8: while saveTab is in flight, closeTab and reloadTab are blocked and close button is disabled
    let resolveWrite!: (res: {
      readonly rel_path: string;
      readonly worktree_id: string | null;
      readonly size: number;
      readonly line_count: number;
      readonly etag: string;
      readonly mtime_ns: number;
    }) => void;
    writeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );
    let savePromise!: Promise<boolean>;
    await act(async () => {
      savePromise = box.current?.saveTab(key, false) ?? Promise.resolve(false);
    });
    const closeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="关闭 README.md"]',
    );
    expect(closeBtn?.disabled).toBe(true);
    expect(box.current?.closeTab(key, true)).toBe(false);
    await act(async () => {
      await box.current?.reloadTab(key);
    });
    expect(readMock).toHaveBeenCalledTimes(1);

    // Closing workspace while save is in flight prunes bucket and drops stale save response
    await act(async () =>
      root.render(
        createElement(BucketedEditorHarness, {
          workspaceId: "ws-b",
          openWorkspaceIds: ["ws-b"],
          api,
          box,
        }),
      ),
    );
    expect(box.current?.totalDirtyCount).toBe(0);
    await act(async () => {
      resolveWrite({
        rel_path: "README.md",
        worktree_id: null,
        size: 14,
        line_count: 1,
        etag: "etag-2",
        mtime_ns: 200,
      });
      expect(await savePromise).toBe(false);
    });
    expect(box.current?.totalDirtyCount).toBe(0);
  });

  it("H4-9 & H4-10: enforces event.source, resets on iframe load, guards opSeq races, retries CDP probe, disables unavailable CDP", async () => {
    let resolveList!: (sessions: readonly PreviewSessionInfo[]) => void;
    let resolveCreate!: (session: PreviewSessionInfo) => void;
    const getCdpMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ available: false, browser_name: null, executable_path: null });
    const closeMock = vi.fn(async () => ({ session_id: "prev-r4", closed: true }));
    const api = makeMockPreviewApi({
      getPreviewCdpStatus: getCdpMock,
      listPreviewSessions: vi.fn(
        () =>
          new Promise<readonly PreviewSessionInfo[]>((resolve) => {
            resolveList = resolve;
          }),
      ),
      createPreviewSession: vi.fn(
        () =>
          new Promise<PreviewSessionInfo>((resolve) => {
            resolveCreate = resolve;
          }),
      ),
      closePreviewSession: closeMock,
    });

    const previewBox: { current: ReturnType<typeof usePreviewSession> | null } = { current: null };

    await act(async () =>
      root.render(createElement(PreviewR4Harness, { active: true, api, previewBox })),
    );
    expect(getCdpMock).toHaveBeenCalledTimes(1);

    // H4-10: CDP failure unlocks probedWsRef -> toggling active false->true retries CDP probe
    await act(async () =>
      root.render(createElement(PreviewR4Harness, { active: false, api, previewBox })),
    );
    await act(async () =>
      root.render(createElement(PreviewR4Harness, { active: true, api, previewBox })),
    );
    expect(getCdpMock).toHaveBeenCalledTimes(2);

    // H4-10: connect interrupted by disconnect closes orphaned session & ignores stale list restore
    const connectBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "连接",
    );
    await act(async () => {
      connectBtn?.click();
    });
    // Resolve stale listPreviewSessions after connect started -> must NOT restore stale session
    await act(async () => {
      resolveList([makeSession({ session_id: "stale-listed" })]);
    });
    expect(container.querySelector("iframe")).toBeNull();

    // Interrupt in-flight connect with disconnect() -> resolved session must be closed as orphan
    await act(async () => {
      await previewBox.current?.disconnect();
    });
    await act(async () => {
      resolveCreate(makeSession({ session_id: "orphan-interrupted" }));
    });
    expect(closeMock).toHaveBeenCalledWith("ws-1", "orphan-interrupted");
    expect(container.querySelector("iframe")).toBeNull();

    // Now do a clean connect to test event.source + onIframeLoad reset
    await act(async () => {
      connectBtn?.click();
    });
    await act(async () => {
      resolveCreate(makeSession({ session_id: "live-1" }));
    });
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    const realWin = { postMessage: vi.fn() } as unknown as Window;
    const evilWin = { postMessage: vi.fn() } as unknown as Window;
    if (iframe) {
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: realWin });
    }

    // H4-9: spoofed event.source (null or foreign window) MUST be rejected
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49300",
          source: evilWin,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "tok-r4",
            type: "element_selected",
            selection: makeSelection(),
          },
        }),
      );
    });
    expect(container.textContent).not.toContain("#cta");

    // Valid source accepted
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49300",
          source: realWin,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "tok-r4",
            type: "element_selected",
            selection: makeSelection(),
          },
        }),
      );
    });
    expect(container.textContent).toContain("#cta");

    // H4-10: unavailable CDP disables checkbox
    const cdpCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(cdpCheckbox?.disabled).toBe(true);
    expect(cdpCheckbox?.checked).toBe(false);

    // H4-9: iframe load resets selection & bridgeReady before re-syncing mode
    await act(async () => {
      iframe?.dispatchEvent(new Event("load"));
    });
    expect(container.textContent).not.toContain("#cta");

    // Direct DesignCdpToggle check
    await act(async () => {
      root.render(
        createElement(DesignCdpToggle, {
          cdpStatus: { available: false, browser_name: null, executable_path: null },
          captureWithCdp: true,
          onToggle: () => {},
        }),
      );
    });
    const toggleInput = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(toggleInput?.disabled).toBe(true);
    expect(toggleInput?.checked).toBe(false);
  });

  it("H4-1 & H4-6: clamps design note payload, preserves scroll_x/scroll_y, uses latest callback & warns if terminal stopped", async () => {
    const parsed = parseBridgeMessage(
      {
        channel: DESIGN_MODE_CHANNEL,
        token: "tok",
        type: "element_selected",
        selection: makeSelection({
          scrollX: 120,
          scrollY: 1450,
          viewport: { width: 0, height: 99999 },
          boundingRect: { x: -250000, y: 250000, width: -10, height: 500000 },
        }),
      },
      "tok",
    );
    expect(parsed?.type).toBe("element_selected");
    if (parsed?.type !== "element_selected") return;
    expect(parsed.selection.scrollX).toBe(120);
    expect(parsed.selection.scrollY).toBe(1450);

    const req = toCreateDesignNoteRequest(parsed.selection, "a".repeat(9500));
    expect(req.scroll_x).toBe(120);
    expect(req.scroll_y).toBe(1450);
    expect(req.viewport).toEqual({ width: 1, height: 16384 });
    expect(req.bounding_rect).toEqual({ x: -100000, y: 100000, width: 0, height: 100000 });
    expect(req.user_note.length).toBe(MAX_DESIGN_USER_NOTE_LEN);

    let resolveNote!: (res: DesignNoteResponse) => void;
    const onSubmitNote = vi.fn(
      () =>
        new Promise<DesignNoteResponse>((resolve) => {
          resolveNote = resolve;
        }),
    );
    const oldInsert = vi.fn(() => true);
    const latestInsert = vi.fn(() => false);

    const renderCard = (insertFn: (text: string) => unknown, running: boolean) =>
      createElement(DesignSelectionCard, {
        selection: makeSelection(),
        consoleErrors: [],
        savingNote: false,
        noteFeedback: null,
        cdpStatus: null,
        captureWithCdp: false,
        focusedTerminalRunning: running,
        onToggleCaptureWithCdp: () => {},
        onNavigate: () => {},
        onClear: () => {},
        onSubmitNote,
        onInsertSnippetToTerminal: insertFn,
      });

    await act(async () => root.render(renderCard(oldInsert, true)));
    const textarea = container.querySelector("textarea");
    expect(textarea?.maxLength).toBe(MAX_DESIGN_USER_NOTE_LEN);
    await act(async () => {
      if (textarea) setTextareaValue(textarea, "改一下间距");
    });

    const sendBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "发往聚焦终端",
    );
    await act(async () => {
      sendBtn?.click();
    });
    // Switch callback while submit is in flight (simulating focus switch to stopped terminal)
    await act(async () => root.render(renderCard(latestInsert, false)));
    await act(async () => {
      resolveNote(makeNoteRes());
    });

    expect(oldInsert).not.toHaveBeenCalled();
    expect(latestInsert).toHaveBeenCalledWith("请处理 @.harness/design-notes/note-r4.md");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("未运行");
  });

  it("H4-3: keeps unloaded pending_approvals on partial agent sync and avoids loaded snapshot count drift", () => {
    const snap1: WorkspacesSnapshotResponse = {
      revision: 1,
      workspaces: [
        {
          workspace_id: "ws-a",
          repo_root: "E:/repos/a",
          branch: "main",
          head_commit: "111",
          is_git_repo: true,
          active_agents: 0,
          orchestrator_running: false,
          pending_approvals: 0,
        },
        {
          workspace_id: "ws-b",
          repo_root: "E:/repos/b",
          branch: "main",
          head_commit: "222",
          is_git_repo: true,
          active_agents: 1,
          orchestrator_running: false,
          pending_approvals: 2,
        },
      ],
      active_workspace_id: "ws-a",
      recent_workspaces: [],
    };
    let store = applyWorkspacesSnapshot(EMPTY_MULTI_WORKSPACE_STORE, snap1);
    // Partial sync without loaded: true preserves unloaded pending_approvals
    store = applyWorkspaceHydration(store, "ws-b", {
      agents: [],
      orchestratorRunning: false,
      autoFixEnabled: true,
    });
    expect(store.workspacesById["ws-b"]?.loaded).toBe(false);
    expect(store.workspacesById["ws-b"]?.summary.pending_approvals).toBe(2);
    expect(selectBackgroundApprovals(store)[0]?.approvalCount).toBe(2);

    // Full hydrate sets loaded: true with 0 approvals, then newer snapshot arrives with 3 approvals
    store = applyWorkspaceHydration(store, "ws-b", {
      tasks: [],
      agents: [],
      approvals: [],
      loaded: true,
    });
    expect(store.workspacesById["ws-b"]?.summary.pending_approvals).toBe(0);

    const snap2: WorkspacesSnapshotResponse = {
      ...snap1,
      revision: 2,
      workspaces: [
        snap1.workspaces[0] as (typeof snap1.workspaces)[number],
        {
          ...(snap1.workspaces[1] as (typeof snap1.workspaces)[number]),
          pending_approvals: 3,
        },
      ],
    };
    expect(collectWorkspacesNeedingHydrate(snap2, store.workspacesById)).toContain("ws-b");
    store = applyWorkspacesSnapshot(store, snap2);
    expect(store.workspacesById["ws-b"]?.summary.pending_approvals).toBe(3);
    expect(selectBackgroundApprovals(store)[0]?.approvalCount).toBe(3);
  });
});
