import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createAgentOsApi } from "../services/agentOsApi";
import type { ProcessLog, ProcessReview, ProcessUsage } from "../types/agentOsPayloads";

export interface UseProcessInspectorOptions {
  readonly workspaceId: string | null;
  readonly processId: string | null;
  readonly apiBaseUrl?: string;
  readonly enabled: boolean;
  readonly usageOnly?: boolean;
}

interface InspectorSnapshot {
  readonly log: ProcessLog | null;
  readonly review: ProcessReview | null;
  readonly usage: ProcessUsage | null;
  readonly error: string | null;
}

const EMPTY_SNAPSHOT: InspectorSnapshot = { log: null, review: null, usage: null, error: null };

type AgentOsApi = ReturnType<typeof createAgentOsApi>;

function unwrapFulfilled<T>(res: PromiseSettledResult<T>): T | null {
  return res.status === "fulfilled" ? res.value : null;
}

async function fetchInspectorSnapshot(
  api: AgentOsApi,
  workspaceId: string,
  processId: string,
  usageOnly: boolean,
): Promise<InspectorSnapshot> {
  if (usageOnly) {
    const [usageRes] = await Promise.allSettled([api.getProcessUsage(workspaceId, processId)]);
    return { ...EMPTY_SNAPSHOT, usage: unwrapFulfilled(usageRes) };
  }
  const [logRes, reviewRes, usageRes] = await Promise.allSettled([
    api.getProcessLog(workspaceId, processId),
    api.getProcessReview(workspaceId, processId),
    api.getProcessUsage(workspaceId, processId),
  ]);
  const log = unwrapFulfilled(logRes);
  const review = unwrapFulfilled(reviewRes);
  const usage = unwrapFulfilled(usageRes);
  const error = !log && !review && !usage ? "未能读取该进程的运行日志、只读回看或用量记录" : null;
  return { log, review, usage, error };
}

export function useProcessInspector(options: UseProcessInspectorOptions) {
  const { workspaceId, processId, apiBaseUrl, enabled, usageOnly = false } = options;
  const api = useMemo(() => createAgentOsApi(apiBaseUrl), [apiBaseUrl]);
  const [snap, setSnap] = useState<InspectorSnapshot>(EMPTY_SNAPSHOT);
  const [loading, setLoading] = useState(false);
  const reqSeqRef = useRef(0);

  const reload = useCallback(async (): Promise<void> => {
    const seq = ++reqSeqRef.current;
    if (!enabled || !workspaceId || !processId) {
      setSnap(EMPTY_SNAPSHOT);
      setLoading(false);
      return;
    }
    setLoading(true);
    const next = await fetchInspectorSnapshot(api, workspaceId, processId, usageOnly);
    if (seq !== reqSeqRef.current) return;
    setSnap(next);
    setLoading(false);
  }, [api, enabled, processId, usageOnly, workspaceId]);

  useEffect(() => {
    void reload();
    return () => {
      reqSeqRef.current += 1;
    };
  }, [reload]);

  return { ...snap, loading, reload };
}
