import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type HarnessApiClient } from "../services/apiClient";
import type { WorkspaceInfo } from "../types/protocol";

export type BootPhase = "connecting" | "port_conflict" | "ready";

export interface HealthBootstrapResult {
  readonly bootPhase: BootPhase;
  readonly bootAttempt: number;
  readonly bootMessage: string;
  readonly retryBootstrap: () => void;
}

export function useHealthBootstrap(
  api: HarnessApiClient,
  onReady: (workspace: WorkspaceInfo) => void,
): HealthBootstrapResult {
  const [bootPhase, setBootPhase] = useState<BootPhase>("connecting");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootMessage, setBootMessage] = useState("正在连接本地 Harness 引擎...");
  const [probeNonce, setProbeNonce] = useState(0);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const retryBootstrap = useCallback((): void => {
    setBootPhase("connecting");
    setBootMessage("正在重新探测本地 Harness 引擎...");
    setProbeNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (bootPhase === "ready" || probeNonce < 0) return;
    let cancelled = false;
    let timer: number | null = null;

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
      try {
        const health = await api.checkHealth();
        if (cancelled) return;
        onReadyRef.current(health.workspace);
        setBootPhase("ready");
      } catch (err) {
        handleProbeError(err);
      }
    };

    void probe();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [api, bootPhase, probeNonce]);

  return { bootPhase, bootAttempt, bootMessage, retryBootstrap };
}
