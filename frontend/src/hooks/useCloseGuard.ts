import { useCallback, useEffect, useRef, useState } from "react";

import type { AgentSlotState } from "../types/protocol";
import type { ActiveWorkspaceWorkSummary } from "../types/workspaces";
import type { BootPhase } from "./useHealthBootstrap";
import { isSlotBusy } from "./useWorkbenchLayout";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function computeEffectiveActiveWork(
  bootPhase: BootPhase,
  orchestratorRunning: boolean,
  agents: readonly AgentSlotState[],
): boolean {
  if (bootPhase === "sidecar_failed" || bootPhase === "port_conflict") return false;
  return orchestratorRunning || agents.some(isSlotBusy);
}

export function computeEffectiveActiveWorkspaces(
  bootPhase: BootPhase,
  summaries: readonly ActiveWorkspaceWorkSummary[],
): readonly ActiveWorkspaceWorkSummary[] {
  if (bootPhase === "sidecar_failed" || bootPhase === "port_conflict") return [];
  return summaries;
}

export interface CloseGuardState {
  readonly closeConfirmOpen: boolean;
  readonly forceClosing: boolean;
  readonly activeWorkspaces: readonly ActiveWorkspaceWorkSummary[];
  readonly cancelClose: () => void;
  readonly confirmForceClose: () => Promise<void>;
  readonly exitApp: () => Promise<void>;
}

export function shouldInterceptCloseRequest(
  disposed: boolean,
  hasActiveWork: boolean,
  forceClosing: boolean,
): boolean {
  return !disposed && (hasActiveWork || forceClosing);
}

export interface ForceCloseDeps {
  readonly isBusy: () => boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly stopWork: () => Promise<void>;
  readonly destroyWindow: (() => Promise<void>) | null;
  readonly onError?: (err: unknown) => void;
  readonly onResetModal: () => void;
}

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
  onError?: (err: unknown) => void,
  activeWorkspaces: readonly ActiveWorkspaceWorkSummary[] = [],
): CloseGuardState {
  const activeRef = useRef(hasActiveWork);
  activeRef.current = hasActiveWork;
  const forceStopRef = useRef(onForceStop);
  forceStopRef.current = onForceStop;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const forceClosingRef = useRef(false);

  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [forceClosing, setForceClosing] = useState(false);

  useEffect(() => {
    if (!hasActiveWork && !forceClosing) {
      setCloseConfirmOpen(false);
    }
  }, [forceClosing, hasActiveWork]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!activeRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested((event) => {
          if (!shouldInterceptCloseRequest(disposed, activeRef.current, forceClosingRef.current)) {
            return;
          }
          event.preventDefault();
          setCloseConfirmOpen(true);
        }),
      )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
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
    if (!forceClosingRef.current) {
      setCloseConfirmOpen(false);
    }
  }, []);

  const confirmForceClose = useCallback(async (): Promise<void> => {
    await runForceCloseFlow({
      isBusy: () => forceClosingRef.current,
      setBusy: (busy) => {
        forceClosingRef.current = busy;
        setForceClosing(busy);
      },
      stopWork: () => forceStopRef.current(),
      destroyWindow: isTauriRuntime()
        ? async () => {
            const { getCurrentWindow } = await import("@tauri-apps/api/window");
            await getCurrentWindow().destroy();
          }
        : null,
      onError: (err) => onErrorRef.current?.(err),
      onResetModal: () => setCloseConfirmOpen(false),
    });
  }, []);

  const exitApp = useCallback(async (): Promise<void> => {
    if (shouldInterceptCloseRequest(false, activeRef.current, forceClosingRef.current)) {
      setCloseConfirmOpen(true);
      return;
    }
    if (isTauriRuntime()) {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().destroy();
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
    cancelClose,
    confirmForceClose,
    exitApp,
  };
}
