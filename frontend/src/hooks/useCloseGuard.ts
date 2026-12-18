import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentSlotState } from "../types/protocol";
import type { ActiveWorkspaceWorkSummary } from "../types/workspaces";
import {
  REQUEST_CLOSE_EVENT,
  runCoordinatedShutdown,
  type ShutdownActiveResponse,
  type ShutdownFailureState,
} from "./shutdownCoordinator";
import type { useDaemonDiagnostics } from "./useDaemonDiagnostics";
import type { BootPhase } from "./useHealthBootstrap";
import { isSlotBusy } from "./useWorkbenchLayout";

const isTauriRuntime = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const isBootBlocked = (p: BootPhase) => p === "daemon_failed" || p === "port_conflict";
const invokeTauriWindow = async (action: "destroy" | "hide"): Promise<void> => {
  const current = (await import("@tauri-apps/api/window")).getCurrentWindow();
  await (action === "hide" ? current.hide() : current.destroy());
};

export const computeEffectiveActiveWork = (
  bootPhase: BootPhase,
  orchestratorRunning: boolean,
  agents: readonly AgentSlotState[],
): boolean => !isBootBlocked(bootPhase) && (orchestratorRunning || agents.some(isSlotBusy));

export const computeEffectiveActiveWorkspaces = (
  bootPhase: BootPhase,
  summaries: readonly ActiveWorkspaceWorkSummary[],
): readonly ActiveWorkspaceWorkSummary[] => (isBootBlocked(bootPhase) ? [] : summaries);

export const shouldInterceptCloseRequest = (
  disposed: boolean,
  hasActiveWork: boolean,
  forceClosing: boolean,
  dirtyTabCount = 0,
): boolean => !disposed && (hasActiveWork || dirtyTabCount > 0 || forceClosing);

export interface CloseGuardState {
  readonly closeConfirmOpen: boolean;
  readonly forceClosing: boolean;
  readonly shutdownFailure: ShutdownFailureState | null;
  readonly activeWorkspaces: readonly ActiveWorkspaceWorkSummary[];
  readonly dirtyTabCount: number;
  readonly cancelClose: () => void;
  readonly confirmCloseWindowOnly: () => Promise<void>;
  readonly confirmForceClose: () => Promise<void>;
  readonly confirmExplicitForceExit: () => Promise<void>;
  readonly exitApp: () => Promise<void>;
}

interface CloseFlowBaseDeps {
  readonly isBusy: () => boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly onError?: (err: unknown) => void;
  readonly onResetModal: () => void;
}

/** 仅关闭桌面窗口（后台运行）：隐藏主窗口保留托盘常驻，不停止 lockbayd 或后台活跃 Agent。 */
export async function runWindowOnlyCloseFlow(
  deps: CloseFlowBaseDeps & { readonly hideWindow: (() => Promise<void>) | null },
): Promise<boolean> {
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

/** 停止活跃任务并退出：先尝试停止全部工作区活跃进程，再销毁桌面窗口。 */
export async function runForceCloseFlow(
  deps: CloseFlowBaseDeps & {
    readonly stopWork: () => Promise<void>;
    readonly destroyWindow: (() => Promise<void>) | null;
  },
): Promise<boolean> {
  if (deps.isBusy()) return false;
  deps.setBusy(true);
  await deps.stopWork().catch((err) => deps.onError?.(err));
  if (!deps.destroyWindow) {
    deps.setBusy(false);
    deps.onResetModal();
    return true;
  }
  return deps.destroyWindow().then(
    () => true,
    (err) => {
      deps.onError?.(err);
      deps.setBusy(false);
      return false;
    },
  );
}

function attachTauriCloseListeners(
  checkPending: () => Promise<boolean>,
  openModal: () => void,
  onError: (err: unknown) => void,
): () => void {
  let disposed = false;
  const unlisteners: Array<() => void> = [];
  const reg = (fn: () => void): void => (disposed ? fn() : void unlisteners.push(fn));
  void import("@tauri-apps/api/window")
    .then((m) =>
      m.getCurrentWindow().onCloseRequested(async (e) => {
        if (disposed || (await checkPending())) {
          e.preventDefault();
          if (!disposed) openModal();
        }
      }),
    )
    .then(reg, () => {});
  void import("@tauri-apps/api/event")
    .then((m) =>
      m.listen(REQUEST_CLOSE_EVENT, async () => {
        const blocked = await checkPending();
        if (!disposed) blocked ? openModal() : await invokeTauriWindow("destroy").catch(onError);
      }),
    )
    .then(reg, () => {});
  return () => {
    disposed = true;
    for (const fn of unlisteners) fn();
  };
}

export function useCloseGuard(
  hasActiveWork: boolean,
  onForceStop: () => Promise<void>,
  onError: (err: unknown) => void,
  activeWorkspaces: readonly ActiveWorkspaceWorkSummary[],
  options: {
    readonly dirtyTabCount: number;
    readonly diagnostics: ReturnType<typeof useDaemonDiagnostics>;
    readonly shutdownActive?: () => Promise<ShutdownActiveResponse>;
  },
): CloseGuardState {
  const safeDirtyCount = Math.max(0, Math.trunc(options.dirtyTabCount));
  const active = hasActiveWork || options.diagnostics.uncertain;
  const forceClosingRef = useRef(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [forceClosing, setForceClosing] = useState(false);
  const [shutdownFailure, setShutdownFailure] = useState<ShutdownFailureState | null>(null);
  const latest = {
    refresh: options.diagnostics.refresh,
    active,
    dirty: safeDirtyCount,
    forceStop: onForceStop,
    shutdownActive: options.shutdownActive,
    onError,
    hasFailure: shutdownFailure !== null,
  };
  const refs = useRef(latest);
  refs.current = latest;

  useEffect(() => {
    if (!active && safeDirtyCount === 0 && !forceClosing && !shutdownFailure)
      setCloseConfirmOpen(false);
  }, [active, forceClosing, safeDirtyCount, shutdownFailure]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (!refs.current.active && refs.current.dirty <= 0) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    const checkPending = async () =>
      (await refs.current.refresh()) ||
      refs.current.active ||
      refs.current.hasFailure ||
      refs.current.dirty > 0 ||
      forceClosingRef.current;
    const onErr = (err: unknown) => refs.current.onError(err);
    const detach = isTauriRuntime()
      ? attachTauriCloseListeners(checkPending, () => setCloseConfirmOpen(true), onErr)
      : null;
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      detach?.();
    };
  }, []);

  const actions = useMemo(() => {
    const onResetModal = (): void => {
      setShutdownFailure(null);
      setCloseConfirmOpen(false);
    };
    const makeDeps = () => ({
      isBusy: () => forceClosingRef.current,
      setBusy: (busy: boolean) => {
        forceClosingRef.current = busy;
        setForceClosing(busy);
      },
      destroyWindow: isTauriRuntime() ? () => invokeTauriWindow("destroy") : null,
      onError: (err: unknown) => refs.current.onError(err),
      onResetModal,
    });
    return {
      cancelClose: () => {
        if (!forceClosingRef.current) onResetModal();
      },
      confirmCloseWindowOnly: async () =>
        void (await runWindowOnlyCloseFlow({
          ...makeDeps(),
          hideWindow: isTauriRuntime() ? () => invokeTauriWindow("hide") : null,
        })),
      confirmForceClose: async () => {
        const base = makeDeps();
        const stopActive = refs.current.shutdownActive;
        await (stopActive
          ? runCoordinatedShutdown({
              ...base,
              stopActive,
              onFailure: setShutdownFailure,
              onClearFailure: () => setShutdownFailure(null),
            })
          : runForceCloseFlow({ ...base, stopWork: () => refs.current.forceStop() }));
      },
      confirmExplicitForceExit: async () =>
        void (await runForceCloseFlow({ ...makeDeps(), stopWork: async () => {} })),
      exitApp: async () => {
        const { active: isAct, hasFailure, dirty } = refs.current;
        if (shouldInterceptCloseRequest(false, isAct || hasFailure, forceClosingRef.current, dirty))
          return setCloseConfirmOpen(true);
        if (isTauriRuntime())
          await invokeTauriWindow("destroy").catch((err) => refs.current.onError(err));
        else if (typeof window !== "undefined") window.close();
      },
    };
  }, []);

  return {
    closeConfirmOpen,
    forceClosing,
    shutdownFailure,
    activeWorkspaces,
    dirtyTabCount: safeDirtyCount,
    ...actions,
  };
}
