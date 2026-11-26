import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type HarnessApiClient } from "../services/apiClient";
import type { WorkspaceInfo } from "../types/protocol";
import type { HealthResponse } from "../types/requests";

export type BootPhase = "connecting" | "port_conflict" | "sidecar_failed" | "ready";

interface TauriBootGlobals {
  readonly __HARNESS_EXPECTED_PARENT_PID__?: number;
  readonly __HARNESS_SIDECAR_ERROR__?: string;
}

function readBootGlobals(): TauriBootGlobals {
  return globalThis as unknown as TauriBootGlobals;
}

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
}

export function shouldRunBootstrapProbe(phase: BootPhase, probeNonce: number): boolean {
  return phase === "connecting" && probeNonce >= 0;
}

export function useHealthBootstrap(
  api: HarnessApiClient,
  onReady: (workspace: WorkspaceInfo) => void,
): HealthBootstrapResult {
  const initialErr = readBootGlobals().__HARNESS_SIDECAR_ERROR__;
  const [bootPhase, setBootPhase] = useState<BootPhase>(
    initialErr ? "sidecar_failed" : "connecting",
  );
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootMessage, setBootMessage] = useState(initialErr ?? "正在连接本地 Harness 引擎...");
  const [probeNonce, setProbeNonce] = useState(0);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const retryBootstrap = useCallback((): void => {
    setBootPhase("connecting");
    setBootMessage("正在重新探测本地 Harness 引擎...");
    setProbeNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (!shouldRunBootstrapProbe(bootPhase, probeNonce)) return;
    let cancelled = false;
    let timer: number | null = null;
    let activeController: AbortController | null = null;
    let unlistenSidecar: (() => void) | null = null;

    const failSidecar = (reason: string): void => {
      if (cancelled) return;
      cancelled = true;
      activeController?.abort();
      if (timer !== null) window.clearTimeout(timer);
      setBootPhase("sidecar_failed");
      setBootMessage(reason);
    };

    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<string>("harness://sidecar-failed", (event) => failSidecar(event.payload)),
        )
        .then((fn) => {
          if (cancelled) fn();
          else unlistenSidecar = fn;
        })
        .catch(() => {});
    }

    const handleProbeError = (err: unknown): void => {
      if (cancelled) return;
      if (err instanceof ApiError && err.code === "PORT_CONFLICT") {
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
        const mismatch = validateHealthOwnership(
          health,
          readBootGlobals().__HARNESS_EXPECTED_PARENT_PID__,
        );
        if (mismatch) {
          failSidecar(mismatch);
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
      unlistenSidecar?.();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [api, bootPhase, probeNonce]);

  return { bootPhase, bootAttempt, bootMessage, retryBootstrap };
}
