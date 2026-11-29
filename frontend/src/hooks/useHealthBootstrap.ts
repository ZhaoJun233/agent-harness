import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type HarnessApiClient } from "../services/apiClient";
import {
  type InitialSidecarState,
  readExpectedParentPid,
  readInitialSidecarState,
} from "../services/apiErrors";
import type { WorkspaceInfo } from "../types/protocol";
import type { HealthResponse } from "../types/requests";

export type BootPhase =
  | "connecting"
  | "port_conflict"
  | "sidecar_failed"
  | "sidecar_error"
  | "ready";

export function validateHealthOwnership(
  health: HealthResponse,
  expectedParentPid: number | null | undefined,
): string | null {
  if (expectedParentPid == null) return null;
  if (health.parent_pid === expectedParentPid) return null;
  return "检测到本地 18420 端口已由另一个 Agent Harness 实例占用，当前窗口无法绑定独立后端。请关闭已有实例或切换到原窗口后重试。";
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

function resolveInitialBootPhase(initial: InitialSidecarState | null): BootPhase {
  if (!initial) return "connecting";
  return initial.terminated ? "sidecar_failed" : "sidecar_error";
}

export function useHealthBootstrap(
  api: HarnessApiClient,
  onReady: (workspace: WorkspaceInfo) => void,
  onInactive?: () => void,
): HealthBootstrapResult {
  const initialSidecar = readInitialSidecarState();
  const [bootPhase, setBootPhase] = useState<BootPhase>(() =>
    resolveInitialBootPhase(initialSidecar),
  );
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootMessage, setBootMessage] = useState(
    initialSidecar?.message ?? "正在连接本地 Harness 引擎...",
  );
  const [probeNonce, setProbeNonce] = useState(0);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onInactiveRef = useRef(onInactive);
  onInactiveRef.current = onInactive;

  const failOwnership = useCallback((reason: string): void => {
    onInactiveRef.current?.();
    setBootPhase("sidecar_failed");
    setBootMessage(reason);
  }, []);

  const reportSidecarError = useCallback((reason: string): void => {
    setBootPhase((prev) =>
      prev === "sidecar_failed" || prev === "port_conflict" ? prev : "sidecar_error",
    );
    setBootMessage(reason);
  }, []);

  const retryBootstrap = useCallback((): void => {
    setBootAttempt(0);
    setBootPhase("connecting");
    setBootMessage("正在重新探测本地 Harness 引擎...");
    setProbeNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const u1 = await listen<string>("harness://sidecar-failed", (event) => {
          if (!disposed) failOwnership(event.payload);
        });
        if (disposed) {
          u1();
          return;
        }
        unlisteners.push(u1);
        const u2 = await listen<string>("harness://sidecar-error", (event) => {
          if (!disposed) reportSidecarError(event.payload);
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
  }, [failOwnership, reportSidecarError]);

  useEffect(() => {
    if (!shouldRunBootstrapProbe(bootPhase, probeNonce)) return;
    let cancelled = false;
    let timer: number | null = null;
    let activeController: AbortController | null = null;

    const handleProbeError = (err: unknown): void => {
      if (cancelled) return;
      if (err instanceof ApiError && err.code === "PORT_CONFLICT") {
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

    const probe = async (): Promise<void> => {
      activeController?.abort();
      activeController = new AbortController();
      try {
        const health = await api.checkHealth(activeController.signal);
        if (cancelled) return;
        const mismatch = validateHealthOwnership(health, readExpectedParentPid());
        if (mismatch) {
          failOwnership(mismatch);
          return;
        }
        onReadyRef.current(health.workspace);
        setBootPhase("ready");
      } catch (err) {
        handleProbeError(err);
      }
    };

    void probe();
    return () => {
      cancelled = true;
      activeController?.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [api, bootPhase, failOwnership, probeNonce]);

  return { bootPhase, bootAttempt, bootMessage, retryBootstrap, failOwnership };
}
