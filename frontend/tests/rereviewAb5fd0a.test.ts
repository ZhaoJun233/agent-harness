import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CloseConfirmModal } from "../src/components/CloseConfirmModal";
import { StartupGuard } from "../src/components/StartupGuard";
import { createSnapshotCoordinator } from "../src/hooks/snapshotSync";
import { computeEffectiveActiveWork, runForceCloseFlow } from "../src/hooks/useCloseGuard";
import { readInitialSidecarState } from "../src/services/apiErrors";
import type { AgentSlotState } from "../src/types/protocol";

function makeSlot(id: string, status: AgentSlotState["status"]): AgentSlotState {
  return {
    agent_id: id,
    status,
    pid: null,
    current_task_id: null,
    preset_id: "shell",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  };
}

describe("rereviewAb5fd0a", () => {
  it("B4: rejects older full-refresh /api/agents when newer partial sync already applied", () => {
    const coordinator = createSnapshotCoordinator();
    coordinator.beginRefresh();
    const fullTicket = coordinator.beginAgentSync();
    const partialTicket = coordinator.beginAgentSync();

    const newerPartial = coordinator.finishAgentsSnapshot(partialTicket, {
      agents: [makeSlot("agent-1", "IDLE")],
      orchestrator_running: false,
      auto_fix_enabled: true,
    });
    expect(newerPartial?.orchestrator_running).toBe(false);

    const staleFull = coordinator.finishAgentsSnapshot(fullTicket, {
      agents: [makeSlot("agent-1", "RUNNING")],
      orchestrator_running: true,
      auto_fix_enabled: true,
    });
    expect(staleFull).toBeNull();

    const preStop = coordinator.beginAgentSync();
    coordinator.advanceAgentSeq();
    expect(
      coordinator.finishAgentsSnapshot(preStop, {
        agents: [makeSlot("agent-1", "RUNNING")],
        orchestrator_running: true,
        auto_fix_enabled: true,
      }),
    ).toBeNull();
  });

  it("B3: clears active close blocking off ready phase and renders exit controls on failure screen", async () => {
    expect(
      computeEffectiveActiveWork("sidecar_failed", true, [makeSlot("agent-1", "RUNNING")]),
    ).toBe(false);
    expect(computeEffectiveActiveWork("port_conflict", true, [])).toBe(false);
    expect(computeEffectiveActiveWork("ready", false, [makeSlot("agent-1", "RUNNING")])).toBe(true);

    const guardHtml = renderToStaticMarkup(
      createElement(StartupGuard, {
        phase: "sidecar_failed",
        attempt: 1,
        message: "sidecar exited",
        apiBaseUrl: "http://127.0.0.1:18420",
        onRetry: () => {},
        onExit: () => {},
      }),
    );
    expect(guardHtml).toContain("退出应用");
    expect(guardHtml).toContain("重新检测");

    const modalHtml = renderToStaticMarkup(
      createElement(CloseConfirmModal, {
        open: true,
        busy: false,
        onCancel: () => {},
        onConfirmForceClose: async () => {},
      }),
    );
    expect(modalHtml).toContain("停止活跃任务并退出");

    let busy = false;
    const destroyWindow = vi.fn(async () => {});
    const ok = await runForceCloseFlow({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      stopWork: async () => {},
      destroyWindow,
      onResetModal: vi.fn(),
    });
    expect(ok).toBe(true);
    expect(destroyWindow).toHaveBeenCalledTimes(1);
  });

  it("S5: preserves active close guard on non-terminal sidecar_error and keeps exit controls reachable", () => {
    expect(computeEffectiveActiveWork("sidecar_error", true, [makeSlot("agent-1", "IDLE")])).toBe(
      true,
    );
    expect(
      computeEffectiveActiveWork("sidecar_error", false, [makeSlot("agent-1", "RUNNING")]),
    ).toBe(true);
    expect(computeEffectiveActiveWork("sidecar_error", false, [])).toBe(false);
    expect(
      computeEffectiveActiveWork("sidecar_failed", true, [makeSlot("agent-1", "RUNNING")]),
    ).toBe(false);

    const errGuardHtml = renderToStaticMarkup(
      createElement(StartupGuard, {
        phase: "sidecar_error",
        attempt: 0,
        message: "pipe read error",
        apiBaseUrl: "http://127.0.0.1:18420",
        onRetry: () => {},
        onExit: () => {},
      }),
    );
    expect(errGuardHtml).toContain("退出应用");
    expect(errGuardHtml).toContain("重新检测");
    expect(errGuardHtml).not.toContain("结束占用进程");
    expect(errGuardHtml).not.toContain("身份指纹");

    const host = globalThis as unknown as {
      __HARNESS_SIDECAR_ERROR__?: string;
      __HARNESS_SIDECAR_TERMINATED__?: boolean;
    };
    try {
      host.__HARNESS_SIDECAR_ERROR__ = "pipe error";
      host.__HARNESS_SIDECAR_TERMINATED__ = false;
      expect(readInitialSidecarState()).toEqual({ message: "pipe error", terminated: false });
      delete host.__HARNESS_SIDECAR_TERMINATED__;
      expect(readInitialSidecarState()).toEqual({ message: "pipe error", terminated: true });
    } finally {
      delete host.__HARNESS_SIDECAR_ERROR__;
      delete host.__HARNESS_SIDECAR_TERMINATED__;
    }
  });

  it("S6: releases agent sync ticket on partial refresh failure without accumulating events", () => {
    const coordinator = createSnapshotCoordinator();
    coordinator.beginRefresh();
    const ticket = coordinator.beginAgentSync();
    expect(coordinator.pendingAgentBufferCount()).toBe(1);

    coordinator.finishRefresh(1, null);
    coordinator.finishAgentsSnapshot(ticket, null);
    expect(coordinator.pendingAgentBufferCount()).toBe(0);

    for (let i = 0; i < 5; i += 1) {
      coordinator.recordEvent({
        type: "agent_status",
        workspace_id: "ws-1",
        payload: makeSlot("agent-1", i % 2 === 0 ? "RUNNING" : "IDLE"),
      });
    }
    expect(coordinator.pendingAgentBufferCount()).toBe(0);

    const next = coordinator.beginAgentSync();
    const applied = coordinator.finishAgentsSnapshot(next, {
      agents: [makeSlot("agent-1", "IDLE")],
      orchestrator_running: false,
      auto_fix_enabled: true,
    });
    expect(applied?.agents[0]?.status).toBe("IDLE");
    expect(coordinator.pendingAgentBufferCount()).toBe(0);
  });
});
