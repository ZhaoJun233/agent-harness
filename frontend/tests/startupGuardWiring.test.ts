// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

const exitAppMock = vi.fn(async () => {});

vi.mock("../src/hooks/useHarnessState", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/hooks/useHarnessState")>();
  return {
    ...actual,
    useHarnessState: () => ({
      bootPhase: "sidecar_failed" as const,
      bootAttempt: 2,
      bootMessage: "后端引擎异常退出",
      wsStatus: "closed" as const,
      activeWorkspaceId: null,
      workspaceOrder: [],
      workspacesById: {},
      recentWorkspaces: [],
      workspace: null,
      presets: [],
      tasks: [],
      agents: [],
      orchestratorRunning: false,
      autoFixEnabled: true,
      approvals: [],
      backgroundApprovals: [],
      activeWorkspacesSummary: [],
      hasActiveWork: false,
      totalActiveWork: false,
      bannerError: null,
      apiBaseUrl: "http://127.0.0.1:18420",
      closeGuard: {
        closeConfirmOpen: false,
        forceClosing: false,
        activeWorkspaces: [],
        dirtyTabCount: 0,
        cancelClose: () => {},
        confirmCloseWindowOnly: async () => {},
        confirmForceClose: async () => {},
        exitApp: exitAppMock,
      },
      retryBootstrap: () => {},
      refreshAll: async () => {},
      hydrateWorkspace: async () => {},
      applyWorkspacesUpdate: async () => {},
      reportError: () => {},
      dismissError: () => {},
    }),
  };
});

describe("startupGuardWiring", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    exitAppMock.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("wires closeGuard.exitApp to StartupGuard onExit during non-ready failure phases", async () => {
    await act(async () => root.render(createElement(App)));
    const buttons = Array.from(container.querySelectorAll("button"));
    const exitBtn = buttons.find((btn) => btn.textContent?.includes("退出应用"));
    expect(exitBtn).toBeDefined();
    await act(async () => {
      exitBtn?.click();
    });
    expect(exitAppMock).toHaveBeenCalledTimes(1);
  });
});
