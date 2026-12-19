import { useEffect, useMemo, useRef, useState } from "react";
import { createSettingsApi } from "../services/settingsApi";
import type { PermissionMode } from "../types/agentOs";
import { SimulationRequestSchema } from "../types/settingsDefaults";

type SettingsApi = ReturnType<typeof createSettingsApi>;

export function useSettingsDetails<
  T extends "health" | "jobs" | "profiles" | "providerDiagnostics",
>(baseUrl: string, method: T) {
  type Data = Awaited<ReturnType<SettingsApi[T]>>;
  const [result, setResult] = useState<{ data?: Data; error?: string }>({});
  useEffect(() => {
    let active = true;
    setResult({});
    void createSettingsApi(baseUrl)
      [method]()
      .then((data) => {
        if (active) setResult({ data: data as Data });
      })
      .catch(() => {
        if (active) setResult({ error: "读取失败" });
      });
    return () => {
      active = false;
    };
  }, [baseUrl, method]);
  return result;
}

export function usePolicySimulation(
  baseUrl: string,
  workspaceId: string,
  initialMode: PermissionMode,
) {
  const api = useMemo(() => createSettingsApi(baseUrl), [baseUrl]);
  const [command, setCommand] = useState("");
  const [mode, setMode] = useState(initialMode);
  const [result, setResult] = useState<Awaited<ReturnType<SettingsApi["simulate"]>> | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const sequence = useRef(0);
  const reset = () => {
    sequence.current++;
    setResult(null);
    setPending(false);
    setError("");
  };
  useEffect(
    () => () => {
      sequence.current++;
    },
    [],
  );
  const simulate = async () => {
    reset();
    const request = SimulationRequestSchema.safeParse({
      command,
      ws_id: workspaceId,
      permission_mode: mode,
    });
    if (!request.success) return setError("请输入有效命令，最多 4096 字节。");
    const id = sequence.current;
    setPending(true);
    try {
      const value = await api.simulate(request.data);
      if (id === sequence.current) setResult(value);
    } catch {
      if (id === sequence.current) setError("未能模拟判定，请检查工作区与命令长度。");
    } finally {
      if (id === sequence.current) setPending(false);
    }
  };
  return {
    result,
    error,
    pending,
    simulate,
    command,
    mode,
    changeCommand: (value: string) => {
      reset();
      setCommand(value);
    },
    changeMode: (value: PermissionMode) => {
      reset();
      setMode(value);
    },
  };
}
