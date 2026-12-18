import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type LockbayApiClient } from "../services/apiClient";
import {
  clearRuntimeAuthCredentials,
  type InitialDaemonState,
  isAwaitingShellAuthToken,
  readExpectedParentPid,
  readInitialDaemonState,
} from "../services/apiErrors";
import type { HealthResponse } from "../types/workspaces";

export type BootPhase = "connecting" | "port_conflict" | "daemon_failed" | "daemon_error" | "ready";

export function validateHealthOwnership(
  health: HealthResponse,
  expectedParentPid: number | null | undefined,
): string | null {
  if (expectedParentPid == null) return null;
  if (health.parent_pid === expectedParentPid) return null;
  return "当前窗口与 Lockbay 守护进程的归属不匹配，请检查服务地址后重试。";
}

export interface HealthBootstrapResult {
  readonly bootPhase: BootPhase;
  readonly bootAttempt: number;
  readonly bootMessage: string;
  readonly retryBootstrap: () => void;
  readonly failOwnership: (reason: string) => void;
}

export function shouldRunBootstrapProbe(phase: BootPhase, probeNonce: number): boolean {
  return phase === "connecting" && probeNonce >= 0;
}

function resolveInitialBootPhase(initial: InitialDaemonState | null): BootPhase {
  if (!initial) return "connecting";
  return initial.terminated ? "daemon_failed" : "daemon_error";
}

export function useHealthBootstrap(
  api: LockbayApiClient,
  onReady: (health: HealthResponse) => void,
  onInactive?: () => void,
): HealthBootstrapResult {
  const initialDaemon = readInitialDaemonState();
  const [bootPhase, setBootPhase] = useState<BootPhase>(() =>
    resolveInitialBootPhase(initialDaemon),
  );
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootMessage, setBootMessage] = useState(
    initialDaemon?.message ?? "正在连接本地 Lockbay 守护进程...",
  );
  const [probeNonce, setProbeNonce] = useState(0);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onInactiveRef = useRef(onInactive);
  onInactiveRef.current = onInactive;

  const failOwnership = useCallback((reason: string): void => {
    clearRuntimeAuthCredentials();
    onInactiveRef.current?.();
    setBootPhase("daemon_failed");
    setBootMessage(reason);
  }, []);

  const reportDaemonError = useCallback((reason: string): void => {
    setBootPhase((prev) =>
      prev === "daemon_failed" || prev === "port_conflict" ? prev : "daemon_error",
    );
    setBootMessage(reason);
  }, []);

  const retryBootstrap = useCallback((): void => {
    setBootAttempt(0);
    setBootPhase("connecting");
    setBootMessage("正在重新探测本地 Lockbay 守护进程...");
    setProbeNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const u1 = await listen<string>("lockbay://daemon-failed", (event) => {
          if (!disposed) failOwnership(event.payload);
        });
        if (disposed) {
          u1();
          return;
        }
        unlisteners.push(u1);
        const u2 = await listen<string>("lockbay://daemon-error", (event) => {
          if (!disposed) reportDaemonError(event.payload);
        });
        if (disposed) {
          u2();
          return;
        }
        unlisteners.push(u2);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [failOwnership, reportDaemonError]);

  useEffect(() => {
    if (!shouldRunBootstrapProbe(bootPhase, probeNonce)) return;
    let cancelled = false;
    let timer: number | null = null;
    let activeController: AbortController | null = null;

    const handleProbeError = (err: unknown): void => {
      if (cancelled) return;
      if (err instanceof ApiError && err.code === "PORT_CONFLICT") {
        clearRuntimeAuthCredentials();
        onInactiveRef.current?.();
        setBootPhase("port_conflict");
        setBootMessage(err.message);
        return;
      }
      if (err instanceof ApiError && err.code !== "NETWORK_ERROR") {
        setBootMessage(err.message);
      }
      setBootAttempt((prev) => prev + 1);
      timer = window.setTimeout(() => {
        void probe();
      }, 800);
    };

    const handleHealth = (health: HealthResponse): void => {
      const mismatch = validateHealthOwnership(health, readExpectedParentPid());
      if (mismatch) {
        failOwnership(mismatch);
        return;
      }
      if (isAwaitingShellAuthToken()) {
        throw new ApiError(0, "NETWORK_ERROR", "正在等待桌面壳同步控制面令牌...");
      }
      onReadyRef.current(health);
      setBootPhase("ready");
    };

    const probe = async (): Promise<void> => {
      const failure = readInitialDaemonState();
      if (failure?.terminated && isAwaitingShellAuthToken()) {
        failOwnership(failure.message);
        return;
      }
      activeController?.abort();
      activeController = new AbortController();
      try {
        const health = await api.checkHealth(activeController.signal);
        if (!cancelled) handleHealth(health);
      } catch (err) {
        handleProbeError(err);
      }
    };

    const onAuthReady = (): void => setProbeNonce((prev) => prev + 1);
    window.addEventListener("lockbay-auth-ready", onAuthReady);
    window.addEventListener("lockbay:auth-updated", onAuthReady);
    void probe();
    return () => {
      cancelled = true;
      window.removeEventListener("lockbay-auth-ready", onAuthReady);
      window.removeEventListener("lockbay:auth-updated", onAuthReady);
      activeController?.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [api, bootPhase, failOwnership, probeNonce]);

  return { bootPhase, bootAttempt, bootMessage, retryBootstrap, failOwnership };
}
