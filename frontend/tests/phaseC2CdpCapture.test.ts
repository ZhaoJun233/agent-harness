// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreviewBrowserTab } from "../src/components/PreviewBrowserTab";
import { type PreviewApi, usePreviewSession } from "../src/hooks/usePreviewSession";
import { createApiClient } from "../src/services/apiClient";
import {
  CdpCaptureStatusSchema,
  type CdpStatusResponse,
  CdpStatusResponseSchema,
  CreateDesignNoteRequestSchema,
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  type DesignNoteResponse,
  DesignNoteResponseSchema,
  type PreviewSessionInfo,
  toCreateDesignNoteRequest,
} from "../src/types/designMode";

function makeSession(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    session_id: "prev-cdp-1",
    workspace_id: "ws-demo",
    target_url: "http://127.0.0.1:5173",
    proxy_origin: "http://127.0.0.1:49200",
    proxy_url: "http://127.0.0.1:49200/?__harness_preview_token=tok-cdp",
    session_token: "tok-cdp",
    created_at: "2026-11-29T10:30:00Z",
    ...overrides,
  };
}

function makeSelection(overrides: Partial<DesignElementSelection> = {}): DesignElementSelection {
  return {
    pageUrl: "http://127.0.0.1:5173/settings",
    viewport: { width: 1280, height: 720 },
    selector: '[data-testid="save-card"]',
    tagName: "section",
    outerHtml: '<section data-testid="save-card">设置卡片</section>',
    computedStyles: { display: "flex", padding: "16px", gap: "12px" },
    boundingRect: { x: 40, y: 80, width: 320, height: 140 },
    textSummary: "设置卡片",
    sourceHint: {
      fileName: "src/components/SettingsCard.tsx",
      lineNumber: 18,
      columnNumber: 5,
      componentName: "SettingsCard",
    },
    breadcrumbs: ["main", 'section[data-testid="save-card"]'],
    hasParent: true,
    hasChild: false,
    consoleErrors: [],
    ...overrides,
  };
}

function makeNoteResponse(overrides: Partial<DesignNoteResponse> = {}): DesignNoteResponse {
  return {
    note_id: "note-cdp-1",
    rel_path: ".harness/design-notes/note-cdp-1.md",
    terminal_prompt: "请查看 @.harness/design-notes/note-cdp-1.md 与元素截图并修复卡片样式",
    task_title: "优化设置卡片视觉层级",
    task_prompt: "参考 @.harness/design-notes/note-cdp-1.md 调整卡片边框与阴影",
    screenshot_rel_path: ".harness/design-captures/note-cdp-1.png",
    cdp_console_errors: ["[CDP console.error] Uncaught TypeError: bad prop"],
    cdp_network_errors: ["[CDP network] 500 GET /api/profile"],
    capture_status: "captured",
    capture_warning: null,
    ...overrides,
  };
}

function makeMockPreviewApi(overrides: Partial<PreviewApi> = {}): PreviewApi {
  const cdpStatus: CdpStatusResponse = {
    available: true,
    browser_name: "Microsoft Edge",
    executable_path: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  };
  return {
    probePreviewPorts: vi.fn(async () => ({ ports: [] })),
    getPreviewCdpStatus: vi.fn(async () => cdpStatus),
    listPreviewSessions: vi.fn(async () => []),
    createPreviewSession: vi.fn(async () => makeSession()),
    closePreviewSession: vi.fn(async () => ({ session_id: "prev-cdp-1", closed: true })),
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

function dispatchBridgeFromIframe(container: HTMLElement, origin: string, data: unknown): void {
  const iframe = container.querySelector("iframe");
  let win = iframe?.contentWindow ?? null;
  if (iframe && !win) {
    const stub = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: stub });
    win = stub;
  }
  window.dispatchEvent(new MessageEvent("message", { origin, source: win, data }));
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

function PreviewTestHarness(props: {
  readonly workspaceId: string | null;
  readonly active?: boolean;
  readonly api: PreviewApi;
  readonly onInsertSnippetToTerminal?: (text: string) => void;
  readonly onCreateDesignTask?: (title: string, prompt: string) => void;
}) {
  const preview = usePreviewSession({
    workspaceId: props.workspaceId,
    active: props.active ?? true,
    api: props.api,
  });
  return createElement(PreviewBrowserTab, {
    preview,
    hasWorkspace: props.workspaceId !== null,
    onInsertSnippetToTerminal: props.onInsertSnippetToTerminal,
    onCreateDesignTask: props.onCreateDesignTask,
  });
}

describe("Phase C2 CDP capture schemas & API routing", () => {
  it("parses CdpStatusResponseSchema, CdpCaptureStatusSchema, and extended DesignNote schemas", () => {
    expect(CdpCaptureStatusSchema.options).toEqual([
      "skipped",
      "captured",
      "unavailable",
      "failed",
    ]);
    const status = CdpStatusResponseSchema.parse({
      available: true,
      browser_name: "Microsoft Edge",
      executable_path: "C:\\msedge.exe",
    });
    expect(status.available).toBe(true);
    expect(status.browser_name).toBe("Microsoft Edge");

    const parsedRes = DesignNoteResponseSchema.parse(makeNoteResponse());
    expect(parsedRes.capture_status).toBe("captured");
    expect(parsedRes.screenshot_rel_path).toBe(".harness/design-captures/note-cdp-1.png");
    expect(parsedRes.cdp_console_errors).toHaveLength(1);
    expect(parsedRes.cdp_network_errors).toHaveLength(1);

    const req = toCreateDesignNoteRequest(makeSelection(), "提高卡片对比度", [], {
      sessionId: "prev-cdp-1",
      includeScreenshot: true,
      includeCdpLogs: true,
    });
    const parsedReq = CreateDesignNoteRequestSchema.parse(req);
    expect(parsedReq.session_id).toBe("prev-cdp-1");
    expect(parsedReq.include_screenshot).toBe(true);
    expect(parsedReq.include_cdp_logs).toBe(true);
  });

  it("calls GET /api/workspaces/{ws_id}/preview/cdp-status with X-Harness-Client header", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          available: true,
          browser_name: "Microsoft Edge",
          executable_path: "C:/msedge.exe",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const client = createApiClient("http://127.0.0.1:18420");
    const status = await client.getPreviewCdpStatus("ws-demo");
    expect(status.browser_name).toBe("Microsoft Edge");
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:18420/api/workspaces/ws-demo/preview/cdp-status");
    expect(new Headers(init?.headers).get("X-Harness-Client")).toBe("desktop-ui");
    fetchSpy.mockRestore();
  });
});

describe("Phase C2 PreviewBrowserTab & DesignSelectionCard CDP capture UX", () => {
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

  it("displays detected browser badge, submits CDP flags when toggled, and shows screenshot feedback + terminal reflow", async () => {
    const api = makeMockPreviewApi();
    const onInsert = vi.fn();

    await act(async () => {
      root.render(
        createElement(PreviewTestHarness, {
          workspaceId: "ws-demo",
          active: true,
          api,
          onInsertSnippetToTerminal: onInsert,
        }),
      );
    });
    expect(api.getPreviewCdpStatus).toHaveBeenCalledTimes(1);
    expect(api.getPreviewCdpStatus).toHaveBeenCalledWith("ws-demo");

    await act(async () => {
      findButtonByText(container, "连接").click();
    });
    await act(async () => {
      dispatchBridgeFromIframe(container, "http://127.0.0.1:49200", {
        channel: DESIGN_MODE_CHANNEL,
        token: "tok-cdp",
        type: "element_selected",
        selection: makeSelection(),
      });
    });

    expect(container.textContent).toContain("附带元素像素截图与深度日志 (CDP)");
    expect(container.textContent).toContain("Microsoft Edge");

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    expect(checkbox?.checked).toBe(false);

    await act(async () => {
      checkbox?.click();
    });
    expect(checkbox?.checked).toBe(true);

    const textarea = container.querySelector("textarea");
    await act(async () => {
      if (textarea) setInputValue(textarea, "请结合截图调整卡片边框对比度");
    });
    await act(async () => {
      findButtonByText(container, "发往聚焦终端").click();
    });

    expect(api.createDesignNote).toHaveBeenCalledWith(
      "ws-demo",
      expect.objectContaining({
        session_id: "prev-cdp-1",
        include_screenshot: true,
        include_cdp_logs: true,
      }),
    );
    expect(container.textContent).toContain(
      "已保存批注与元素截图 (.harness/design-captures/note-cdp-1.png)",
    );
    expect(onInsert).toHaveBeenCalledWith(
      "请查看 @.harness/design-notes/note-cdp-1.md 与元素截图并修复卡片样式",
    );
  });

  it("degrades gracefully when local Edge/Chrome is unavailable and still delivers terminal_prompt", async () => {
    const api = makeMockPreviewApi({
      getPreviewCdpStatus: vi.fn(async () => ({
        available: false,
        browser_name: null,
        executable_path: null,
      })),
      createDesignNote: vi.fn(async () =>
        makeNoteResponse({
          screenshot_rel_path: null,
          cdp_console_errors: [],
          cdp_network_errors: [],
          capture_status: "unavailable",
          capture_warning: "未检测到本机 Edge/Chrome",
          terminal_prompt: "请查看 @.harness/design-notes/note-cdp-1.md 并按纯文本批注修改",
        }),
      ),
    });
    const onInsert = vi.fn();

    await act(async () => {
      root.render(
        createElement(PreviewTestHarness, {
          workspaceId: "ws-demo",
          active: true,
          api,
          onInsertSnippetToTerminal: onInsert,
        }),
      );
    });
    await act(async () => {
      findButtonByText(container, "连接").click();
    });
    await act(async () => {
      dispatchBridgeFromIframe(container, "http://127.0.0.1:49200", {
        channel: DESIGN_MODE_CHANNEL,
        token: "tok-cdp",
        type: "element_selected",
        selection: makeSelection(),
      });
    });

    expect(container.textContent).toContain("未检测到本机 Edge/Chrome（自动降级纯文本）");

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => {
      checkbox?.click();
    });
    const textarea = container.querySelector("textarea");
    await act(async () => {
      if (textarea) setInputValue(textarea, "增大按钮间距");
    });
    await act(async () => {
      findButtonByText(container, "发往聚焦终端").click();
    });

    expect(container.textContent).toContain(
      "已保存纯文本批注（CDP 降级：未检测到本机 Edge/Chrome）",
    );
    expect(onInsert).toHaveBeenCalledWith(
      "请查看 @.harness/design-notes/note-cdp-1.md 并按纯文本批注修改",
    );
  });

  it("guards same-tick double-submit on createDesignNote and disables navigation/clear/CDP controls while in flight", async () => {
    let resolveNote: ((res: DesignNoteResponse) => void) | null = null;
    const createNoteSpy = vi.fn(
      () =>
        new Promise<DesignNoteResponse>((resolve) => {
          resolveNote = resolve;
        }),
    );
    const api = makeMockPreviewApi({ createDesignNote: createNoteSpy });
    const onInsert = vi.fn();
    const onCreateTask = vi.fn();

    await act(async () => {
      root.render(
        createElement(PreviewTestHarness, {
          workspaceId: "ws-demo",
          active: true,
          api,
          onInsertSnippetToTerminal: onInsert,
          onCreateDesignTask: onCreateTask,
        }),
      );
    });
    await act(async () => {
      findButtonByText(container, "连接").click();
    });
    await act(async () => {
      dispatchBridgeFromIframe(container, "http://127.0.0.1:49200", {
        channel: DESIGN_MODE_CHANNEL,
        token: "tok-cdp",
        type: "element_selected",
        selection: makeSelection({ hasParent: true, hasChild: true }),
      });
    });

    const textarea = container.querySelector("textarea");
    await act(async () => {
      if (textarea) setInputValue(textarea, "防止双击重复提交");
    });

    const sendBtn = findButtonByText(container, "发往聚焦终端");
    const taskBtn = findButtonByText(container, "转为新建任务");
    await act(async () => {
      sendBtn.click();
      taskBtn.click();
      sendBtn.click();
    });

    expect(createNoteSpy).toHaveBeenCalledTimes(1);

    const parentBtn = findButtonByText(container, "父级 ↑");
    const childBtn = findButtonByText(container, "子级 ↓");
    const clearBtn = findButtonByText(container, "清除选区");
    const crumbBtn = findButtonByText(container, "main");
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(parentBtn.disabled).toBe(true);
    expect(childBtn.disabled).toBe(true);
    expect(clearBtn.disabled).toBe(true);
    expect(crumbBtn.disabled).toBe(true);
    expect(checkbox?.disabled).toBe(true);

    await act(async () => {
      resolveNote?.(makeNoteResponse());
    });

    expect(parentBtn.disabled).toBe(false);
    expect(childBtn.disabled).toBe(false);
    expect(clearBtn.disabled).toBe(false);
    expect(crumbBtn.disabled).toBe(false);
    expect(checkbox?.disabled).toBe(false);
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onCreateTask).not.toHaveBeenCalled();
  });
});
