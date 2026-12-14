// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalWorkspace } from "../src/components/TerminalWorkspace";
import { useLayoutPreferences } from "../src/hooks/useLayoutPreferences";
import { clampTerminalFontSize, isSlotVisibleInWorkspace } from "../src/hooks/useWorkbenchLayout";
import type { AgentSlotState } from "../src/types/protocol";
import { WARM_DARK_XTERM_THEME, WARM_LIGHT_XTERM_THEME } from "../src/types/terminalThemes";

const termMocks = vi.hoisted(() => ({
  socketDispose: vi.fn(),
  socketCtor: vi.fn(),
  fitFn: vi.fn(),
  termDispose: vi.fn(),
  write: vi.fn(),
  optionsList: [] as Array<{ theme?: unknown; fontSize?: number }>,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: { theme?: unknown; fontSize?: number } = {};
    constructor() {
      termMocks.optionsList.push(this.options);
    }
    loadAddon(): void {}
    attachCustomKeyEventHandler(): void {}
    open(): void {}
    write = termMocks.write;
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
      termMocks.termDispose();
    }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit(): void {
      termMocks.fitFn();
    }
  },
}));

vi.mock("../src/services/wsClient", () => ({
  createTerminalSocket: (opts: unknown) => {
    termMocks.socketCtor(opts);
    return {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      dispose: termMocks.socketDispose,
    };
  },
}));

const demoSlots: readonly AgentSlotState[] = [
  {
    agent_id: "agent-1",
    status: "RUNNING",
    pid: 111,
    current_task_id: null,
    preset_id: "codex",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  },
  {
    agent_id: "agent-2",
    status: "IDLE",
    pid: null,
    current_task_id: null,
    preset_id: "claude",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  },
];

function WorkspaceHarness({
  expandedAgentId,
  themeKind,
  slots = demoSlots,
}: {
  readonly slots?: readonly AgentSlotState[];
  readonly expandedAgentId: string | null;
  readonly themeKind: "dark" | "light";
}) {
  const layout = useLayoutPreferences();
  return createElement(TerminalWorkspace, {
    activeWorkspaceId: "ws-repo",
    workspaceOrder: ["ws-repo"],
    workspacesById: {
      "ws-repo": {
        summary: {
          workspace_id: "ws-repo",
          repo_root: "E:/repo",
          branch: "main",
          head_commit: "abc",
          is_git_repo: true,
          active_agents: 1,
          orchestrator_running: false,
          pending_approvals: 0,
        },
        info: null,
        tasks: [],
        agents: demoSlots,
        orchestratorRunning: false,
        autoFixEnabled: true,
        approvals: [],
        loaded: true,
      },
    },
    slots,
    aliases: { "agent-1": "前端助手" },
    layout,
    focusedAgentId: "agent-1",
    expandedAgentId,
    renamingAgentId: null,
    busyKeys: new Set<string>(),
    canStartManual: true,
    xtermTheme: themeKind === "dark" ? WARM_DARK_XTERM_THEME : WARM_LIGHT_XTERM_THEME,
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

describe("terminalWorkspaceKeepAlive", () => {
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
    termMocks.socketDispose.mockClear();
    termMocks.socketCtor.mockClear();
    termMocks.fitFn.mockClear();
    termMocks.termDispose.mockClear();
    termMocks.optionsList.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("switches Shell focus reporting without reconnecting", async () => {
    const slot = demoSlots[0];
    if (!slot) throw new Error("Missing demo slot");
    termMocks.write.mockClear();
    const render = (preset: AgentSlotState["preset_id"]) =>
      act(async () =>
        root.render(
          createElement(WorkspaceHarness, {
            expandedAgentId: null,
            themeKind: "dark",
            slots: [{ ...slot, preset_id: preset }],
          }),
        ),
      );
    await render("codex");
    const socket = termMocks.socketCtor.mock.calls[0]?.[0] as { onData(data: string): void };
    const combined = "\x1b[?1004;2004h";
    await act(async () => socket.onData(combined));
    expect(termMocks.write).toHaveBeenLastCalledWith(combined);
    await render("shell");
    expect(termMocks.write).toHaveBeenCalledWith("\x1b[?1004l");
    await act(async () => socket.onData(combined));
    expect(termMocks.write).toHaveBeenLastCalledWith("\x1b[?2004h");
    await render("custom");
    await act(async () => socket.onData(combined));
    expect(termMocks.write).toHaveBeenLastCalledWith(combined);
    expect(termMocks.socketDispose).not.toHaveBeenCalled();
  });

  it("computes slot visibility for tabs/grid/expand and clamps fontSize", () => {
    expect(clampTerminalFontSize(8)).toBe(11);
    expect(clampTerminalFontSize(22)).toBe(16);
    expect(
      isSlotVisibleInWorkspace("agent-2", {
        viewMode: "tabs",
        expandedAgentId: null,
        focusedAgentId: "agent-1",
        forceTabs: false,
      }),
    ).toBe(false);
    expect(
      isSlotVisibleInWorkspace("agent-2", {
        viewMode: "grid",
        expandedAgentId: "agent-2",
        focusedAgentId: "agent-1",
        forceTabs: false,
      }),
    ).toBe(true);
  });

  it("hides surplus grid slots without disposing or remounting them", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
    try {
      const base = demoSlots[0];
      if (!base) throw new Error("Missing demo slot");
      const four = ["agent-1", "agent-2", "agent-3", "agent-4"].map((agent_id) => ({
        ...base,
        agent_id,
      }));
      const render = (slots: readonly AgentSlotState[]) =>
        act(async () =>
          root.render(
            createElement(WorkspaceHarness, { expandedAgentId: null, themeKind: "dark", slots }),
          ),
        );
      await render(four);
      const third = container.querySelector<HTMLElement>('[data-slot-id="agent-3"]');
      expect(third?.inert).toBe(false);
      await render(four.slice(0, 2));
      expect(third?.inert).toBe(true);
      expect(container.querySelectorAll("[data-slot-id].hidden")).toHaveLength(2);
      await render(four);
      expect(container.querySelector('[data-slot-id="agent-3"]')).toBe(third);
      expect(termMocks.socketCtor).toHaveBeenCalledTimes(4);
      expect(termMocks.socketDispose).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps PTY/WS alive across grid/tabs switch, pane zoom, font resize, and theme switch", async () => {
    await act(async () =>
      root.render(createElement(WorkspaceHarness, { expandedAgentId: null, themeKind: "dark" })),
    );
    expect(termMocks.socketCtor).toHaveBeenCalledTimes(2);

    const tabsBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("标签模式"),
    );
    await act(async () => {
      tabsBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const slot2Wrap = container.querySelector('[data-slot-id="agent-2"]') as HTMLElement | null;
    expect(slot2Wrap?.className).toContain("hidden");
    expect(slot2Wrap?.inert).toBe(true);
    expect(termMocks.socketDispose).not.toHaveBeenCalled();

    const plusBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "A+",
    );
    await act(async () => {
      plusBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(termMocks.optionsList[0]?.fontSize).toBe(14);

    await act(async () =>
      root.render(
        createElement(WorkspaceHarness, { expandedAgentId: "agent-1", themeKind: "light" }),
      ),
    );
    expect(termMocks.optionsList[0]?.theme).toEqual(WARM_LIGHT_XTERM_THEME);
    expect(termMocks.socketDispose).not.toHaveBeenCalled();
  });
});
