// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeEditorPane } from "../src/components/CodeEditorPane";
import { DiffFileViewer } from "../src/components/DiffFileViewer";
import { RightInspectorPanel } from "../src/components/RightInspectorPanel";
import {
  applyTabSaved,
  closeEditorTab,
  type EditorTab,
  isTabDirty,
  MAX_EDITOR_TABS,
  makeEditorTabKey,
  updateTabDraft,
  upsertTabFromPreview,
} from "../src/hooks/editorTabsState";
import {
  type CodeEditorApi,
  type CodeEditorHandle,
  useCodeEditor,
} from "../src/hooks/useCodeEditor";
import { ApiError } from "../src/services/apiClient";
import { parseUnifiedDiff } from "../src/types/diff";
import type { AgentSlotState } from "../src/types/protocol";
import {
  type WorkspaceFilePreviewResponse,
  WriteWorkspaceFileRequestSchema,
  WriteWorkspaceFileResponseSchema,
} from "../src/types/requests";
import {
  ensureSingleLineTerminalText,
  formatCodeSelectionRef,
  formatDiffLineRef,
} from "../src/types/shellPath";

vi.mock("../src/components/CodeMirrorSurface", () => ({
  default: (props: {
    readonly value: string;
    readonly editable: boolean;
    readonly onChange: (next: string) => void;
    readonly onSave: () => void;
    readonly onSelectionChange?: (
      sel: {
        readonly startLine: number;
        readonly endLine: number;
        readonly text: string;
      } | null,
    ) => void;
  }) =>
    createElement(
      "div",
      { "data-testid": "mock-cm", "data-editable": String(props.editable) },
      createElement("textarea", {
        "data-testid": "mock-cm-input",
        value: props.value,
        readOnly: !props.editable,
        onChange: (e: Event) => props.onChange((e.target as HTMLTextAreaElement).value),
      }),
      createElement(
        "button",
        {
          type: "button",
          "data-testid": "mock-cm-select",
          onClick: () =>
            props.onSelectionChange?.({
              startLine: 10,
              endLine: 15,
              text: "const ok = true;\nreturn ok;",
            }),
        },
        "mock-select",
      ),
      createElement(
        "button",
        { type: "button", "data-testid": "mock-cm-save", onClick: props.onSave },
        "mock-save",
      ),
    ),
}));

function makePreview(
  overrides: Partial<WorkspaceFilePreviewResponse> = {},
): WorkspaceFilePreviewResponse {
  return {
    rel_path: "src/app.ts",
    worktree_id: null,
    size: 24,
    line_count: 2,
    is_binary: false,
    redacted: false,
    truncated: false,
    language_hint: "typescript",
    content: "export const a = 1;\n",
    etag: "sha-v1",
    mtime_ns: 1000,
    editable: true,
    readonly_reason: null,
    ...overrides,
  };
}

describe("editorTabsState pure reducers", () => {
  it("tracks multi-tab open, dirty state, max-12 clean eviction, all-dirty guard, save & close", () => {
    let tabs: readonly EditorTab[] = [];
    let activeKey: string | null = null;
    for (let i = 0; i < MAX_EDITOR_TABS; i += 1) {
      const res = upsertTabFromPreview(tabs, makePreview({ rel_path: `src/f${i}.ts` }), activeKey);
      expect(res.error).toBeNull();
      tabs = res.tabs;
      activeKey = res.activeKey;
    }
    expect(tabs).toHaveLength(MAX_EDITOR_TABS);

    // 13th tab evicts oldest clean non-active tab (f0)
    const evicted = upsertTabFromPreview(tabs, makePreview({ rel_path: "src/f12.ts" }), activeKey);
    expect(evicted.error).toBeNull();
    expect(evicted.tabs).toHaveLength(MAX_EDITOR_TABS);
    expect(evicted.tabs.some((t) => t.relPath === "src/f0.ts")).toBe(false);
    expect(evicted.tabs.some((t) => t.relPath === "src/f12.ts")).toBe(true);

    // Make all 12 tabs dirty -> 13th open is blocked with clear message
    let allDirty = evicted.tabs;
    for (const tab of allDirty) {
      allDirty = updateTabDraft(allDirty, tab.key, `${tab.draftContent}// dirty`);
    }
    expect(allDirty.every(isTabDirty)).toBe(true);
    const blocked = upsertTabFromPreview(
      allDirty,
      makePreview({ rel_path: "src/overflow.ts" }),
      evicted.activeKey,
    );
    expect(blocked.error).toContain("12");
    expect(blocked.tabs).toHaveLength(MAX_EDITOR_TABS);

    // applyTabSaved clears dirty flag and updates etag/size/lineCount
    const targetKey = makeEditorTabKey(null, "src/f12.ts");
    const saved = applyTabSaved(allDirty, targetKey, {
      rel_path: "src/f12.ts",
      worktree_id: null,
      size: 40,
      line_count: 3,
      etag: "sha-v2",
      mtime_ns: 2000,
    });
    const savedTab = saved.find((t) => t.key === targetKey);
    expect(savedTab?.etag).toBe("sha-v2");
    expect(savedTab && isTabDirty(savedTab)).toBe(false);

    // closeEditorTab selects neighbor cleanly
    const closed = closeEditorTab(saved, targetKey, targetKey);
    expect(closed.tabs).toHaveLength(MAX_EDITOR_TABS - 1);
    expect(closed.nextActiveKey).toBe(makeEditorTabKey(null, "src/f11.ts"));
  });

  it("validates WriteWorkspaceFileRequestSchema and WriteWorkspaceFileResponseSchema", () => {
    expect(
      WriteWorkspaceFileRequestSchema.safeParse({
        path: "src/app.ts",
        worktree_id: "wt-1",
        content: "hello",
        expected_etag: "abc",
        force_overwrite: false,
      }).success,
    ).toBe(true);
    expect(WriteWorkspaceFileRequestSchema.safeParse({ path: "   ", content: "x" }).success).toBe(
      false,
    );
    expect(
      WriteWorkspaceFileResponseSchema.safeParse({
        rel_path: "src/app.ts",
        worktree_id: null,
        size: 5,
        line_count: 1,
        etag: "sha-2",
        mtime_ns: 99,
      }).success,
    ).toBe(true);
  });
});

describe("shellPath reflow & DiffFileViewer", () => {
  it("sanitizes newlines/control chars and truncates snippets to <= 160 chars", () => {
    const longLine = "x".repeat(220);
    const codeRef = formatCodeSelectionRef("src/app.ts", 10, 15, `line1\r\nline2\t${longLine}`);
    expect(codeRef).not.toBeNull();
    expect(codeRef?.startsWith("@src/app.ts:L10-L15 ")).toBe(true);
    expect(codeRef?.endsWith(" ")).toBe(true);
    expect(ensureSingleLineTerminalText(codeRef ?? "")).toBe(codeRef);
    expect((codeRef ?? "").length).toBeLessThanOrEqual("@src/app.ts:L10-L15 ".length + 161);

    const diffRef = formatDiffLineRef("src/app.ts", 42, "add", "const ok = true;\r\nrm -rf /");
    expect(diffRef).toBe("@src/app.ts:L42 +const ok = true; rm -rf / ");
    expect(formatCodeSelectionRef("bad\npath.ts", 1, 2, "x")).toBeNull();
    expect(ensureSingleLineTerminalText("ok text ")).toBe("ok text ");
    expect(ensureSingleLineTerminalText("bad\nline")).toBeNull();

    // P1-1: strip C1 controls (0x80-0x9F) & Unicode line separators (U+2028/U+2029), reject NaN lines
    const c1Dirty = "a\u009bb\u009dc\u0085d\u2028e\u2029f";
    const c1CodeRef = formatCodeSelectionRef("src/app.ts", 1, 2, c1Dirty);
    expect(c1CodeRef).toBe("@src/app.ts:L1-L2 a b c d e f ");
    expect(ensureSingleLineTerminalText(c1CodeRef ?? "")).toBe(c1CodeRef);
    expect(formatDiffLineRef("src/app.ts", 3, "add", c1Dirty)).toBe("@src/app.ts:L3 +a b c d e f ");
    expect(ensureSingleLineTerminalText("x\u009by")).toBeNull();
    expect(ensureSingleLineTerminalText("x\u2028y")).toBeNull();
    expect(formatCodeSelectionRef("src/app.ts", Number.NaN, 5, "x")).toBeNull();
    expect(formatCodeSelectionRef("src/app.ts", 1, Number.POSITIVE_INFINITY, "x")).toBeNull();
  });

  it("invokes onSendLineToTerminal from DiffFileViewer with path, lineNo, kind, and content", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const sent: Array<readonly [string, number | null, string, string]> = [];
    const files = parseUnifiedDiff(
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n export const a = 1;\n+export const b = 2;\n",
      [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 0 }],
    );

    await act(async () =>
      root.render(
        createElement(DiffFileViewer, {
          files,
          onSendLineToTerminal: (p, ln, k, c) => sent.push([p, ln, k, c]),
        }),
      ),
    );

    const sendBtn = container.querySelector('button[aria-label="发送 src/app.ts 第 2 行 到终端"]');
    expect(sendBtn).not.toBeNull();
    await act(async () => {
      sendBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(sent).toEqual([["src/app.ts", 2, "add", "export const b = 2;"]]);

    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
});

function EditorPaneHarness(props: {
  readonly api: CodeEditorApi;
  readonly slots: readonly AgentSlotState[];
  readonly editorBox: { current: CodeEditorHandle | null };
  readonly onSnippetSent: (token: string) => void;
}) {
  const editor = useCodeEditor({
    workspaceId: "ws-1",
    sourceWorktreeId: "wt-live",
    api: props.api,
  });
  props.editorBox.current = editor;
  return createElement(CodeEditorPane, {
    editor,
    slots: props.slots,
    aliases: { "agent-2": "后端助手" },
    onInsertSnippetToTerminal: props.onSnippetSent,
  });
}

describe("useCodeEditor & CodeEditorPane UX", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("handles edit -> save -> 409 conflict reload/force-overwrite, active worktree banner, and readonly fallbacks", async () => {
    const readMock = vi.fn<CodeEditorApi["readWorkspaceFile"]>();
    const writeMock = vi.fn<CodeEditorApi["writeWorkspaceFile"]>();
    const api: CodeEditorApi = { readWorkspaceFile: readMock, writeWorkspaceFile: writeMock };
    const snippetSent = vi.fn();
    const editorBox: { current: CodeEditorHandle | null } = { current: null };

    const runningSlot: AgentSlotState = {
      agent_id: "agent-2",
      status: "RUNNING",
      pid: 99,
      current_task_id: "task-1",
      preset_id: "claude",
      worktree_id: "wt-live",
      worktree_path: "/repo/.harness/worktrees/wt-live",
      last_error: null,
    };

    await act(async () =>
      root.render(
        createElement(EditorPaneHarness, {
          api,
          slots: [runningSlot],
          editorBox,
          onSnippetSent: snippetSent,
        }),
      ),
    );

    readMock.mockResolvedValueOnce(
      makePreview({ rel_path: "src/app.ts", worktree_id: "wt-live", etag: "etag-1" }),
    );
    await act(async () => {
      await editorBox.current?.openFile("src/app.ts", "wt-live");
    });

    expect(container.textContent).toContain(
      "该隔离区正由 后端助手 (agent-2) 运行中，保存时将校验冲突",
    );

    // Selection reflow button emits sanitized @path:L10-L15 snippet
    const mockSelectBtn = container.querySelector('[data-testid="mock-cm-select"]');
    await act(async () => {
      mockSelectBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const sendSelBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("发选区到终端 (L10-L15)"),
    );
    expect(sendSelBtn).toBeDefined();
    await act(async () => {
      sendSelBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(snippetSent).toHaveBeenCalledWith("@src/app.ts:L10-L15 const ok = true; return ok; ");

    const key = makeEditorTabKey("wt-live", "src/app.ts");
    await act(async () => {
      editorBox.current?.updateDraft(key, "export const a = 2;\n");
    });

    // Closing dirty tab shows inline confirm rather than silently closing
    const closeBtn = container.querySelector('button[aria-label="关闭 app.ts"]');
    await act(async () => {
      closeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.textContent).toContain("放弃 app.ts 的未保存修改？");
    const cancelCloseBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "取消",
    );
    await act(async () => {
      cancelCloseBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Save triggers 409 CONFLICT
    writeMock.mockRejectedValueOnce(new ApiError(409, "CONFLICT", "文件已被外部或 Agent 修改"));
    await act(async () => {
      await editorBox.current?.saveTab(key, false);
    });
    expect(writeMock).toHaveBeenCalledWith("ws-1", {
      path: "src/app.ts",
      worktree_id: "wt-live",
      content: "export const a = 2;\n",
      expected_etag: "etag-1",
      force_overwrite: false,
    });
    expect(container.textContent).toContain("文件已被外部或 Agent 修改");
    expect(container.textContent).toContain("重新加载磁盘版本");
    expect(container.textContent).toContain("保留本地强制保存");

    // Click "保留本地强制保存" -> force_overwrite: true
    writeMock.mockResolvedValueOnce({
      rel_path: "src/app.ts",
      worktree_id: "wt-live",
      size: 20,
      line_count: 2,
      etag: "etag-2",
      mtime_ns: 2000,
    });
    const forceBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("保留本地强制保存"),
    );
    await act(async () => {
      forceBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(writeMock).toHaveBeenLastCalledWith("ws-1", {
      path: "src/app.ts",
      worktree_id: "wt-live",
      content: "export const a = 2;\n",
      expected_etag: "etag-1",
      force_overwrite: true,
    });
    expect(container.textContent).toContain("已保存");

    // Trigger conflict again and click "重新加载磁盘版本"
    await act(async () => {
      editorBox.current?.updateDraft(key, "export const a = 3;\n");
    });
    writeMock.mockRejectedValueOnce(new ApiError(409, "CONFLICT", "外部版本已更新"));
    await act(async () => {
      await editorBox.current?.saveTab(key, false);
    });
    readMock.mockResolvedValueOnce(
      makePreview({
        rel_path: "src/app.ts",
        worktree_id: "wt-live",
        content: "export const a = 99;\n",
        etag: "etag-3",
      }),
    );
    const reloadBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("重新加载磁盘版本"),
    );
    await act(async () => {
      reloadBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(editorBox.current?.activeTab?.draftContent).toBe("export const a = 99;\n");
    expect(editorBox.current?.activeTab?.conflictMessage).toBeNull();

    // Redacted / binary / truncated read-only fallbacks
    readMock.mockResolvedValueOnce(
      makePreview({
        rel_path: ".env",
        worktree_id: null,
        redacted: true,
        editable: false,
        readonly_reason: "sensitive",
        content: null,
        etag: null,
      }),
    );
    await act(async () => {
      await editorBox.current?.openFile(".env", null);
    });
    expect(container.textContent).toContain("敏感凭据文件已受保护脱敏");

    readMock.mockResolvedValueOnce(
      makePreview({
        rel_path: "logo.png",
        worktree_id: null,
        is_binary: true,
        editable: false,
        readonly_reason: "binary",
        content: null,
        etag: null,
      }),
    );
    await act(async () => {
      await editorBox.current?.openFile("logo.png", null);
    });
    expect(container.textContent).toContain("二进制文件");

    readMock.mockResolvedValueOnce(
      makePreview({
        rel_path: "huge.log",
        worktree_id: null,
        truncated: true,
        editable: false,
        readonly_reason: "truncated",
      }),
    );
    await act(async () => {
      await editorBox.current?.openFile("huge.log", null);
    });
    expect(container.textContent).toContain("已截断为只读视图");

    // Verify RightInspectorPanel renames tab to "代码编辑" and renders "宽视图" toggle
    const toggleWide = vi.fn();
    await act(async () =>
      root.render(
        createElement(RightInspectorPanel, {
          open: true,
          width: 500,
          activeTab: "files",
          workspaceId: "ws-1",
          target: null,
          targetBranch: "main",
          aliases: {},
          wideView: false,
          onChangeWidth: () => {},
          onChangeTab: () => {},
          onToggleWideView: toggleWide,
          onClose: () => {},
          onMutated: async () => {},
        }),
      ),
    );
    expect(container.textContent).toContain("代码编辑");
    expect(container.textContent).toContain("宽视图");
  });

  it("handles async editor races, snapshot-dirty save feedback, clean save no-op, and stale close-confirm dismissal", async () => {
    const readMock = vi.fn<CodeEditorApi["readWorkspaceFile"]>();
    const writeMock = vi.fn<CodeEditorApi["writeWorkspaceFile"]>();
    const api: CodeEditorApi = { readWorkspaceFile: readMock, writeWorkspaceFile: writeMock };
    const editorBox: { current: CodeEditorHandle | null } = { current: null };

    await act(async () =>
      root.render(
        createElement(EditorPaneHarness, {
          api,
          slots: [],
          editorBox,
          onSnippetSent: () => {},
        }),
      ),
    );

    // 1. Open clean file -> saveTab on clean tab is a no-op
    readMock.mockResolvedValueOnce(makePreview({ rel_path: "src/race.ts", etag: "etag-r1" }));
    await act(async () => {
      await editorBox.current?.openFile("src/race.ts", null);
    });
    const key = makeEditorTabKey(null, "src/race.ts");
    let cleanResult = true;
    await act(async () => {
      cleanResult = (await editorBox.current?.saveTab(key, false)) ?? true;
    });
    expect(cleanResult).toBe(false);
    expect(writeMock).not.toHaveBeenCalled();

    // 2. Double saveTab in same tick sends only 1 PUT; edit while saving yields snapshot-dirty feedback
    await act(async () => {
      editorBox.current?.updateDraft(key, "line1\nline2\n");
    });
    // Trigger dirty close confirmation first to verify saving clears it when clean
    let resolveSave!: (value: {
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
          resolveSave = resolve;
        }),
    );
    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    await act(async () => {
      p1 = editorBox.current?.saveTab(key, false) ?? Promise.resolve(false);
      p2 = editorBox.current?.saveTab(key, false) ?? Promise.resolve(false);
    });
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(await p2).toBe(false);

    // Edit while save is in flight
    await act(async () => {
      editorBox.current?.updateDraft(key, "line1\nline2\nline3");
    });
    await act(async () => {
      resolveSave({
        rel_path: "src/race.ts",
        worktree_id: null,
        size: 12,
        line_count: 2,
        etag: "etag-r2",
        mtime_ns: 200,
      });
      await p1;
    });
    expect(editorBox.current?.activeTab?.saveFeedback?.text).toBe("已保存快照，仍有未保存更改");
    expect(editorBox.current?.activeTab && isTabDirty(editorBox.current.activeTab)).toBe(true);
    expect(editorBox.current?.activeTab?.lineCount).toBe(3);

    // 3. Stale close-confirm bar auto-dismisses when dirty tab is saved cleanly
    const closeBtn = container.querySelector('button[aria-label="关闭 race.ts"]');
    await act(async () => {
      closeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.textContent).toContain("放弃 race.ts 的未保存修改？");
    writeMock.mockResolvedValueOnce({
      rel_path: "src/race.ts",
      worktree_id: null,
      size: 17,
      line_count: 3,
      etag: "etag-r3",
      mtime_ns: 300,
    });
    await act(async () => {
      await editorBox.current?.saveTab(key, false);
    });
    expect(container.textContent).not.toContain("放弃 race.ts 的未保存修改？");

    // 4. openFile does NOT overwrite edits typed while GET was in flight
    let resolveOpen!: (val: WorkspaceFilePreviewResponse) => void;
    readMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
    );
    let openPromise!: Promise<void>;
    await act(async () => {
      openPromise = editorBox.current?.openFile("src/race.ts", null) ?? Promise.resolve();
    });
    await act(async () => {
      editorBox.current?.updateDraft(key, "user-typed-during-get");
    });
    await act(async () => {
      resolveOpen(makePreview({ rel_path: "src/race.ts", content: "stale-disk", etag: "etag-r3" }));
      await openPromise;
    });
    expect(editorBox.current?.activeTab?.draftContent).toBe("user-typed-during-get");

    // 5. reloadTab does NOT resurrect a tab closed while reload is in flight
    let resolveReload!: (val: WorkspaceFilePreviewResponse) => void;
    readMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReload = resolve;
        }),
    );
    let reloadPromise!: Promise<void>;
    await act(async () => {
      reloadPromise = editorBox.current?.reloadTab(key) ?? Promise.resolve();
    });
    await act(async () => {
      editorBox.current?.closeTab(key, true);
    });
    expect(editorBox.current?.tabs).toHaveLength(0);
    await act(async () => {
      resolveReload(makePreview({ rel_path: "src/race.ts", content: "reloaded", etag: "etag-r4" }));
      await reloadPromise;
    });
    expect(editorBox.current?.tabs).toHaveLength(0);
  });
});
