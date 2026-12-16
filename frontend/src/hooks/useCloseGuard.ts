import { useCallback, useEffect, useRef, useState } from "react";

import type { AgentSlotState } from "../types/protocol";
import type { ActiveWorkspaceWorkSummary } from "../types/workspaces";
import type { useDaemonDiagnostics } from "./useDaemonDiagnostics";
import type { BootPhase } from "./useHealthBootstrap";
import { isSlotBusy } from "./useWorkbenchLayout";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invokeTauriWindow(action: "destroy" | "hide"): Promise<void> {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const current = getCurrentWindow();
  await (action === "hide" ? current.hide() : current.destroy());
}

export function computeEffectiveActiveWork(
  bootPhase: BootPhase,
  orchestratorRunning: boolean,
  agents: readonly AgentSlotState[],
): boolean {
  if (bootPhase === "daemon_failed" || bootPhase === "port_conflict") return false;
  return orchestratorRunning || agents.some(isSlotBusy);
}

export function computeEffectiveActiveWorkspaces(
  bootPhase: BootPhase,
  summaries: readonly ActiveWorkspaceWorkSummary[],
): readonly ActiveWorkspaceWorkSummary[] {
  if (bootPhase === "daemon_failed" || bootPhase === "port_conflict") return [];
  return summaries;
}

export interface CloseGuardState {
  readonly closeConfirmOpen: boolean;
  readonly forceClosing: boolean;
  readonly activeWorkspaces: readonly ActiveWorkspaceWorkSummary[];
  readonly dirtyTabCount: number;
  readonly cancelClose: () => void;
  readonly confirmCloseWindowOnly: () => Promise<void>;
  readonly confirmForceClose: () => Promise<void>;
  readonly exitApp: () => Promise<void>;
}

export function shouldInterceptCloseRequest(
  disposed: boolean,
  hasActiveWork: boolean,
  forceClosing: boolean,
  dirtyTabCount = 0,
): boolean {
  return !disposed && (hasActiveWork || dirtyTabCount > 0 || forceClosing);
}

export interface ForceCloseDeps {
  readonly isBusy: () => boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly stopWork: () => Promise<void>;
  readonly destroyWindow: (() => Promise<void>) | null;
  readonly onError?: (err: unknown) => void;
  readonly onResetModal: () => void;
}

export interface WindowOnlyCloseDeps {
  readonly isBusy: () => boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly hideWindow: (() => Promise<void>) | null;
  readonly onError?: (err: unknown) => void;
  readonly onResetModal: () => void;
}

/**
 * 仅关闭桌面窗口（后台运行）：隐藏主窗口以保留系统托盘常驻，不停止 lockbayd 或任何后台活跃 Agent。
 */
export async function runWindowOnlyCloseFlow(deps: WindowOnlyCloseDeps): Promise<boolean> {
  if (deps.isBusy()) return false;
  deps.setBusy(true);
  try {
    if (deps.hideWindow) await deps.hideWindow();
    deps.onResetModal();
    return true;
  } catch (err) {
    deps.onError?.(err);
    return false;
  } finally {
    deps.setBusy(false);
  }
}

/**
 * 停止活跃任务并退出：先尝试停止全部工作区活跃进程，再销毁桌面窗口。
 */
export async function runForceCloseFlow(deps: ForceCloseDeps): Promise<boolean> {
  if (deps.isBusy()) return false;
  deps.setBusy(true);
  try {
    await deps.stopWork();
  } catch (err) {
    deps.onError?.(err);
  }
  if (deps.destroyWindow) {
    try {
      await deps.destroyWindow();
      return true;
    } catch (err) {
      deps.onError?.(err);
      deps.setBusy(false);
      return false;
    }
  }
  deps.setBusy(false);
  deps.onResetModal();
  return true;
}

export function useCloseGuard(
  hasActiveWork: boolean,
  onForceStop: () => Promise<void>,
  onError: (err: unknown) => void,
  activeWorkspaces: readonly ActiveWorkspaceWorkSummary[],
  {
    dirtyTabCount,
    diagnostics,
  }: { dirtyTabCount: number; diagnostics: ReturnType<typeof useDaemonDiagnostics> },
): CloseGuardState {
  const refreshRef = useRef(diagnostics.refresh);
  refreshRef.current = diagnostics.refresh;
  const safeDirtyCount = Math.max(0, Math.trunc(dirtyTabCount));
  const hasPendingGuard = hasActiveWork || diagnostics.uncertain || safeDirtyCount > 0;
  const activeRef = useRef(hasActiveWork);
  activeRef.current = hasActiveWork || diagnostics.uncertain;
  const dirtyRef = useRef(safeDirtyCount);
  dirtyRef.current = safeDirtyCount;
  const forceStopRef = useRef(onForceStop);
  forceStopRef.current = onForceStop;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const forceClosingRef = useRef(false);

  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [forceClosing, setForceClosing] = useState(false);

  useEffect(() => {
    if (!hasPendingGuard && !forceClosing) setCloseConfirmOpen(false);
  }, [forceClosing, hasPendingGuard]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!activeRef.current && dirtyRef.current <= 0) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested(async (event) => {
          const pending = await refreshRef.current();
          if (disposed) return event.preventDefault();
          if (pending || activeRef.current || dirtyRef.current > 0 || forceClosingRef.current) {
            event.preventDefault();
            setCloseConfirmOpen(true);
          }
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // 非 Tauri 环境或未授予权限时降级为 beforeunload
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const cancelClose = useCallback((): void => {
    if (!forceClosingRef.current) setCloseConfirmOpen(false);
  }, []);

  const setBusy = useCallback((busy: boolean): void => {
    forceClosingRef.current = busy;
    setForceClosing(busy);
  }, []);

  const confirmCloseWindowOnly = useCallback(async (): Promise<void> => {
    await runWindowOnlyCloseFlow({
      isBusy: () => forceClosingRef.current,
      setBusy,
      hideWindow: isTauriRuntime() ? () => invokeTauriWindow("hide") : null,
      onError: (err) => onErrorRef.current?.(err),
      onResetModal: () => setCloseConfirmOpen(false),
    });
  }, [setBusy]);

  const confirmForceClose = useCallback(async (): Promise<void> => {
    await runForceCloseFlow({
      isBusy: () => forceClosingRef.current,
      setBusy,
      stopWork: () => forceStopRef.current(),
      destroyWindow: isTauriRuntime() ? () => invokeTauriWindow("destroy") : null,
      onError: (err) => onErrorRef.current?.(err),
      onResetModal: () => setCloseConfirmOpen(false),
    });
  }, [setBusy]);

  const exitApp = useCallback(async (): Promise<void> => {
    if (
      shouldInterceptCloseRequest(
        false,
        activeRef.current,
        forceClosingRef.current,
        dirtyRef.current,
      )
    ) {
      setCloseConfirmOpen(true);
      return;
    }
    if (isTauriRuntime()) {
      try {
        await invokeTauriWindow("destroy");
      } catch (err) {
        onErrorRef.current?.(err);
      }
      return;
    }
    if (typeof window !== "undefined") window.close();
  }, []);

  return {
    closeConfirmOpen,
    forceClosing,
    activeWorkspaces,
    dirtyTabCount: safeDirtyCount,
    cancelClose,
    confirmCloseWindowOnly,
    confirmForceClose,
    exitApp,
  };
}
