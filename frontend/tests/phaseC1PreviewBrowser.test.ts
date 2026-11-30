// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreviewBrowserTab } from "../src/components/PreviewBrowserTab";
import { RightInspectorPanel } from "../src/components/RightInspectorPanel";
import { TaskFormModal } from "../src/components/TaskFormModal";
import { type PreviewApi, usePreviewSession } from "../src/hooks/usePreviewSession";
import { createApiClient } from "../src/services/apiClient";
import {
  ClosePreviewSessionResponseSchema,
  CreateDesignNoteRequestSchema,
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  type DesignNoteResponse,
  DesignNoteResponseSchema,
  PreviewPortsResponseSchema,
  type PreviewSessionInfo,
  PreviewSessionInfoSchema,
  parseBridgeMessage,
} from "../src/types/designMode";

function makeSession(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    session_id: "prev-1",
    workspace_id: "ws-demo",
    target_url: "http://127.0.0.1:5173",
    proxy_origin: "http://127.0.0.1:49152",
    proxy_url: "http://127.0.0.1:49152/?__harness_preview_token=tok-secret",
    session_token: "tok-secret",
    created_at: "2026-11-29T09:00:00Z",
    ...overrides,
  };
}

function makeSelection(overrides: Partial<DesignElementSelection> = {}): DesignElementSelection {
  return {
    pageUrl: "http://127.0.0.1:5173/dashboard",
    viewport: { width: 1280, height: 720 },
    selector: '[data-testid="submit-btn"]',
    tagName: "button",
    outerHtml: '<button data-testid="submit-btn">保存</button>',
    computedStyles: { display: "inline-flex", padding: "8px 16px", color: "rgb(255, 255, 255)" },
    boundingRect: { x: 100, y: 200, width: 120, height: 36 },
    textSummary: "保存",
    sourceHint: {
      fileName: "src/components/ActionBar.tsx",
      lineNumber: 42,
      columnNumber: 7,
      componentName: "ActionBar",
    },
    breadcrumbs: ["main", "section.toolbar", 'button[data-testid="submit-btn"]'],
    hasParent: true,
    hasChild: false,
    consoleErrors: ["TypeError: Cannot read properties of undefined"],
    ...overrides,
  };
}

function makeNoteResponse(overrides: Partial<DesignNoteResponse> = {}): DesignNoteResponse {
  return {
    note_id: "note-1",
    rel_path: ".harness/design-notes/note-1.md",
    terminal_prompt: "请查看 @.harness/design-notes/note-1.md 并按设计批注调整按钮样式",
    task_title: "调整 ActionBar 按钮样式",
    task_prompt: "参考 @.harness/design-notes/note-1.md 修改按钮圆角与内边距",
    screenshot_rel_path: null,
    cdp_console_errors: [],
    cdp_network_errors: [],
    capture_status: "skipped",
    capture_warning: null,
    ...overrides,
  };
}

function makeMockPreviewApi(overrides: Partial<PreviewApi> = {}): PreviewApi {
  return {
    probePreviewPorts: vi.fn(async () => ({
      ports: [{ port: 5173, url: "http://127.0.0.1:5173", label: "Vite" }],
    })),
    getPreviewCdpStatus: vi.fn(async () => ({
      available: false,
      browser_name: null,
      executable_path: null,
    })),
    listPreviewSessions: vi.fn(async () => []),
    createPreviewSession: vi.fn(async () => makeSession()),
    closePreviewSession: vi.fn(async () => ({ session_id: "prev-1", closed: true })),
    createDesignNote: vi.fn(async () => makeNoteResponse()),
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === text,
  );
  if (!match) {
    throw new Error(`Button not found: ${text}`);
  }
  return match;
}

describe("Phase C1 designMode schemas & strict bridge parser", () => {
  it("validates PreviewSessionInfo, PreviewPorts, ClosePreviewSession, CreateDesignNoteRequest, DesignNoteResponse", () => {
    expect(PreviewSessionInfoSchema.parse(makeSession()).session_id).toBe("prev-1");
    expect(
      PreviewPortsResponseSchema.parse({
        ports: [{ port: 3000, url: "http://127.0.0.1:3000", label: "Next.js" }],
      }).ports,
    ).toHaveLength(1);
    expect(
      ClosePreviewSessionResponseSchema.parse({ session_id: "prev-1", closed: true }).closed,
    ).toBe(true);
    expect(
      CreateDesignNoteRequestSchema.parse({
        page_url: "http://127.0.0.1:5173",
        viewport: { width: 1280, height: 720 },
        selector: "#hero",
        outer_html: "<div id='hero'>Hi</div>",
        computed_styles: { display: "flex" },
        bounding_rect: { x: 0, y: 0, width: 400, height: 120 },
        text_summary: "Hi",
        source_hint: {
          file_name: "src/Hero.tsx",
          line_number: 12,
          column_number: 4,
          component_name: "Hero",
        },
        console_errors: [],
        user_note: "把主标题间距加大 8px",
      }).selector,
    ).toBe("#hero");
    expect(DesignNoteResponseSchema.parse(makeNoteResponse()).note_id).toBe("note-1");
    expect(
      CreateDesignNoteRequestSchema.safeParse({
        page_url: "   ",
        viewport: { width: 100, height: 100 },
        selector: "#a",
        outer_html: "",
        computed_styles: {},
        bounding_rect: { x: 0, y: 0, width: 10, height: 10 },
        text_summary: "",
        source_hint: null,
        console_errors: [],
        user_note: "note",
      }).success,
    ).toBe(false);
  });

  it("strictly validates bridge postMessage channel, token, and discriminated payloads", () => {
    const selection = makeSelection();
    expect(
      parseBridgeMessage(
        { channel: DESIGN_MODE_CHANNEL, token: "tok-1", type: "bridge_ready" },
        "tok-1",
      ),
    ).toEqual({ type: "bridge_ready" });

    expect(
      parseBridgeMessage(
        { channel: DESIGN_MODE_CHANNEL, token: "tok-1", type: "selection_cleared" },
        "tok-1",
      ),
    ).toEqual({ type: "selection_cleared" });

    expect(
      parseBridgeMessage(
        { channel: DESIGN_MODE_CHANNEL, token: "tok-1", type: "element_selected", selection },
        "tok-1",
      ),
    ).toEqual({ type: "element_selected", selection });

    expect(
      parseBridgeMessage(
        {
          channel: DESIGN_MODE_CHANNEL,
          token: "tok-1",
          type: "console_errors",
          errors: ["ReferenceError: x is not defined"],
        },
        "tok-1",
      ),
    ).toEqual({ type: "console_errors", errors: ["ReferenceError: x is not defined"] });

    // Mismatched token
    expect(
      parseBridgeMessage(
        { channel: DESIGN_MODE_CHANNEL, token: "wrong-token", type: "bridge_ready" },
        "tok-1",
      ),
    ).toBeNull();
    // Wrong channel
    expect(
      parseBridgeMessage(
        { channel: "other-channel", token: "tok-1", type: "bridge_ready" },
        "tok-1",
      ),
    ).toBeNull();
    // Malformed element_selected payload
    expect(
      parseBridgeMessage(
        {
          channel: DESIGN_MODE_CHANNEL,
          token: "tok-1",
          type: "element_selected",
          selection: { selector: "" },
        },
        "tok-1",
      ),
    ).toBeNull();
    // Non-object / unknown type
    expect(parseBridgeMessage("hello", "tok-1")).toBeNull();
    expect(
      parseBridgeMessage(
        { channel: DESIGN_MODE_CHANNEL, token: "tok-1", type: "unknown" },
        "tok-1",
      ),
    ).toBeNull();
  });
});

function PreviewTestHarness(props: {
  readonly workspaceId: string | null;
  readonly active?: boolean;
  readonly api: PreviewApi;
  readonly onInsertSnippetToTerminal?: (text: string) => void;
  readonly onCreateDesignTask?: (title: string, prompt: string) => void;
}) {
  const preview = usePreviewSession({
    workspaceId: props.workspaceId,
    active: props.active,
    api: props.api,
  });
  return createElement(PreviewBrowserTab, {
    preview,
    hasWorkspace: props.workspaceId !== null,
    onInsertSnippetToTerminal: props.onInsertSnippetToTerminal,
    onCreateDesignTask: props.onCreateDesignTask,
  });
}

describe("Phase C1 PreviewBrowserTab + usePreviewSession + Dual-Exit Reflow", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("probes ports, connects via proxy, enforces origin/token on postMessage, and supports dual-exit reflow", async () => {
    const api = makeMockPreviewApi();
    const onInsert = vi.fn();
    const onCreateTask = vi.fn();

    await act(async () => {
      root.render(
        createElement(PreviewTestHarness, {
          workspaceId: "ws-demo",
          api,
          onInsertSnippetToTerminal: onInsert,
          onCreateDesignTask: onCreateTask,
        }),
      );
    });

    await act(async () => {
      findButtonByText(container, "探测端口").click();
    });
    expect(api.probePreviewPorts).toHaveBeenCalledWith("ws-demo");
    expect(container.textContent).toContain("Vite :5173");

    await act(async () => {
      findButtonByText(container, "连接").click();
    });
    expect(api.createPreviewSession).toHaveBeenCalledWith("ws-demo", "http://127.0.0.1:5173");

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("src")).toBe(
      "http://127.0.0.1:49152/?__harness_preview_token=tok-secret",
    );

    const postMessageSpy = vi.fn();
    if (iframe) {
      Object.defineProperty(iframe, "contentWindow", {
        configurable: true,
        value: { postMessage: postMessageSpy },
      });
    }

    // Enable Design Mode -> sends set_mode ONLY to session.proxy_origin
    await act(async () => {
      findButtonByText(container, "Design Mode").click();
    });
    expect(postMessageSpy).toHaveBeenCalledWith(
      {
        channel: DESIGN_MODE_CHANNEL,
        token: "tok-secret",
        type: "set_mode",
        enabled: true,
      },
      "http://127.0.0.1:49152",
    );
    expect(postMessageSpy.mock.calls.every((call) => call[1] === "http://127.0.0.1:49152")).toBe(
      true,
    );

    const sel = makeSelection();

    // Wrong origin must be ignored
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://evil.example:49152",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "tok-secret",
            type: "element_selected",
            selection: sel,
          },
        }),
      );
    });
    expect(container.textContent).not.toContain("src/components/ActionBar.tsx:42");

    // Wrong token must be ignored
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49152",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "wrong-token",
            type: "element_selected",
            selection: sel,
          },
        }),
      );
    });
    expect(container.textContent).not.toContain("src/components/ActionBar.tsx:42");

    // Valid origin + token + source -> renders DesignSelectionCard
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49152",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "tok-secret",
            type: "element_selected",
            selection: sel,
          },
        }),
      );
    });
    expect(container.textContent).toContain('[data-testid="submit-btn"]');
    expect(container.textContent).toContain("120 × 36");
    expect(container.textContent).toContain("src/components/ActionBar.tsx:42");
    expect(container.textContent).toContain("padding: 8px 16px");
    expect(container.textContent).toContain("页面报错 (1)");

    // Hierarchy button sends navigate to proxy_origin
    await act(async () => {
      findButtonByText(container, "父级 ↑").click();
    });
    expect(postMessageSpy).toHaveBeenCalledWith(
      {
        channel: DESIGN_MODE_CHANNEL,
        token: "tok-secret",
        type: "navigate",
        direction: "parent",
      },
      "http://127.0.0.1:49152",
    );

    // Primary exit: 发往聚焦终端
    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();
    await act(async () => {
      if (textarea) setInputValue(textarea, "把圆角改成 12px 并加大内边距");
    });
    await act(async () => {
      findButtonByText(container, "发往聚焦终端").click();
    });
    expect(api.createDesignNote).toHaveBeenCalledTimes(1);
    expect(onInsert).toHaveBeenCalledWith(
      "请查看 @.harness/design-notes/note-1.md 并按设计批注调整按钮样式",
    );

    // Secondary exit: 转为新建任务
    await act(async () => {
      if (textarea) setInputValue(textarea, "拆分独立 PrimaryButton 组件");
    });
    await act(async () => {
      findButtonByText(container, "转为新建任务").click();
    });
    expect(api.createDesignNote).toHaveBeenCalledTimes(2);
    expect(onCreateTask).toHaveBeenCalledWith(
      "调整 ActionBar 按钮样式",
      "参考 @.harness/design-notes/note-1.md 修改按钮圆角与内边距",
      { note: ".harness/design-notes/note-1.md", screenshot: null },
    );
  });

  it("prefills TaskFormModal from initialTitle/initialPrompt and renders 4th 页面预览 tab in RightInspectorPanel", async () => {
    await act(async () => {
      root.render(
        createElement(TaskFormModal, {
          mode: {
            kind: "create",
            initialTitle: "优化登录按钮视觉",
            initialPrompt: "请查看 @.harness/design-notes/n1.md",
          },
          existingTasks: [],
          submitting: false,
          onSubmitCreate: async () => undefined,
          onSubmitRetry: async () => undefined,
          onClose: () => undefined,
        }),
      );
    });

    const titleInput = container.querySelector<HTMLInputElement>("#task-title");
    const promptInput = container.querySelector<HTMLTextAreaElement>("#task-prompt");
    expect(titleInput?.value).toBe("优化登录按钮视觉");
    expect(promptInput?.value).toBe("请查看 @.harness/design-notes/n1.md");

    const onChangeTab = vi.fn();
    await act(async () => {
      root.render(
        createElement(RightInspectorPanel, {
          open: true,
          width: 560,
          activeTab: "preview",
          workspaceId: "ws-demo",
          target: null,
          targetBranch: "main",
          aliases: {},
          previewTabContent: createElement("div", { "data-testid": "preview-slot" }, "预览已挂载"),
          onChangeWidth: () => undefined,
          onChangeTab,
          onClose: () => undefined,
          onMutated: async () => undefined,
        }),
      );
    });

    expect(container.textContent).toContain("页面预览");
    expect(container.querySelector('[data-testid="preview-slot"]')?.textContent).toBe("预览已挂载");
    await act(async () => {
      findButtonByText(container, "代码编辑").click();
    });
    expect(onChangeTab).toHaveBeenCalledWith("files");
  });

  it("routes workspace-scoped preview API calls with X-Harness-Client header", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ports: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = createApiClient("http://127.0.0.1:18420");
    await client.probePreviewPorts("ws-demo");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:18420/api/workspaces/ws-demo/preview/ports");
    expect(new Headers(init?.headers).get("X-Harness-Client")).toBe("desktop-ui");
  });

  it("does not echo set_mode on bridge_ready and clears selection on selection_cleared or toggle off", async () => {
    const api = makeMockPreviewApi();
    await act(async () => {
      root.render(createElement(PreviewTestHarness, { workspaceId: "ws-demo", api }));
    });
    await act(async () => {
      findButtonByText(container, "连接").click();
    });

    const iframe = container.querySelector("iframe");
    const postMessageSpy = vi.fn();
    if (iframe) {
      Object.defineProperty(iframe, "contentWindow", {
        configurable: true,
        value: { postMessage: postMessageSpy },
      });
    }

    // P0-1: bridge_ready must NOT echo set_mode back
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49152",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: { channel: DESIGN_MODE_CHANNEL, token: "tok-secret", type: "bridge_ready" },
        }),
      );
    });
    expect(postMessageSpy).not.toHaveBeenCalled();

    // Turn on Design Mode & select element -> selection_cleared clears card
    await act(async () => {
      findButtonByText(container, "Design Mode").click();
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49152",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "tok-secret",
            type: "element_selected",
            selection: makeSelection(),
          },
        }),
      );
    });
    expect(container.textContent).toContain('[data-testid="submit-btn"]');

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49152",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: { channel: DESIGN_MODE_CHANNEL, token: "tok-secret", type: "selection_cleared" },
        }),
      );
    });
    expect(container.textContent).not.toContain('[data-testid="submit-btn"]');

    // Re-select and toggle Design Mode OFF -> card must also clear
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:49152",
          source: (iframe?.contentWindow ?? null) as MessageEventSource | null,
          data: {
            channel: DESIGN_MODE_CHANNEL,
            token: "tok-secret",
            type: "element_selected",
            selection: makeSelection(),
          },
        }),
      );
    });
    expect(container.textContent).toContain('[data-testid="submit-btn"]');
    await act(async () => {
      findButtonByText(container, "Design Mode").click();
    });
    expect(container.textContent).not.toContain('[data-testid="submit-btn"]');
  });

  it("guards double-submit, clears dead session on failed reconnect, and closes orphaned session on workspace switch", async () => {
    let resolveFirst: ((s: PreviewSessionInfo) => void) | null = null;
    const createSpy = vi.fn(
      () =>
        new Promise<PreviewSessionInfo>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const closeSpy = vi.fn(async () => ({ session_id: "prev-1", closed: true }));
    const api = makeMockPreviewApi({
      createPreviewSession: createSpy,
      closePreviewSession: closeSpy,
    });

    await act(async () => {
      root.render(createElement(PreviewTestHarness, { workspaceId: "ws-a", api }));
    });

    // Double-submit while connecting issues only 1 createPreviewSession
    const form = container.querySelector("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Switch workspace mid-connect -> when ws-a's create resolves, it must be closed immediately
    await act(async () => {
      root.render(createElement(PreviewTestHarness, { workspaceId: "ws-b", api }));
    });
    await act(async () => {
      resolveFirst?.(makeSession({ session_id: "orphan-a", workspace_id: "ws-a" }));
    });
    expect(closeSpy).toHaveBeenCalledWith("ws-a", "orphan-a");
    expect(container.querySelector("iframe")).toBeNull();

    // Failed reconnect after closing previous session must clear dead session
    const api2 = makeMockPreviewApi({
      createPreviewSession: vi
        .fn()
        .mockResolvedValueOnce(makeSession({ session_id: "alive-1", workspace_id: "ws-b" }))
        .mockRejectedValueOnce(new Error("forbidden")),
    });
    await act(async () => {
      root.render(createElement(PreviewTestHarness, { workspaceId: "ws-b", api: api2 }));
    });
    await act(async () => {
      findButtonByText(container, "连接").click();
    });
    expect(container.querySelector("iframe")).not.toBeNull();

    await act(async () => {
      findButtonByText(container, "连接").click();
    });
    expect(api2.closePreviewSession).toHaveBeenCalledWith("ws-b", "alive-1");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("创建预览代理会话失败");
  });

  it("keeps the same iframe DOM node mounted across desktop -> tablet -> mobile preset switches", async () => {
    const api = makeMockPreviewApi();
    await act(async () => {
      root.render(createElement(PreviewTestHarness, { workspaceId: "ws-demo", api }));
    });
    await act(async () => {
      findButtonByText(container, "连接").click();
    });

    const iframeDesktop = container.querySelector("iframe");
    expect(iframeDesktop).not.toBeNull();

    await act(async () => {
      findButtonByText(container, "平板").click();
    });
    const iframeTablet = container.querySelector("iframe");
    expect(iframeTablet).toBe(iframeDesktop);

    await act(async () => {
      findButtonByText(container, "手机").click();
    });
    const iframeMobile = container.querySelector("iframe");
    expect(iframeMobile).toBe(iframeDesktop);
  });
});
