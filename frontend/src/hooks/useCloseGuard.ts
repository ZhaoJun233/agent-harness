import { useCallback, useEffect, useRef, useState } from "react";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface CloseGuardState {
  readonly closeConfirmOpen: boolean;
  readonly forceClosing: boolean;
  readonly cancelClose: () => void;
  readonly confirmForceClose: () => Promise<void>;
}

export function useCloseGuard(
  hasActiveWork: boolean,
  onForceStop: () => Promise<void>,
  onError?: (err: unknown) => void,
): CloseGuardState {
  const activeRef = useRef(hasActiveWork);
  activeRef.current = hasActiveWork;
  const forceStopRef = useRef(onForceStop);
  forceStopRef.current = onForceStop;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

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
          if (disposed || !activeRef.current) return;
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
    if (!forceClosing) {
      setCloseConfirmOpen(false);
    }
  }, [forceClosing]);

  const confirmForceClose = useCallback(async (): Promise<void> => {
    setForceClosing(true);
    try {
      await forceStopRef.current();
    } catch (err) {
      onErrorRef.current?.(err);
    }
    if (isTauriRuntime()) {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().destroy();
        return;
      } catch (err) {
        onErrorRef.current?.(err);
        setForceClosing(false);
        return;
      }
    }
    setForceClosing(false);
    setCloseConfirmOpen(false);
  }, []);

  return { closeConfirmOpen, forceClosing, cancelClose, confirmForceClose };
}
