import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../services/apiErrors";
import { createSkillsHubApi } from "../services/skillsHubApi";
import type { SkillSummary } from "../types/agentOs";
import type { HubServer } from "../types/skillsHub";
import { useSecondaryRequest } from "./useSecondaryRequest";

type Api = ReturnType<typeof createSkillsHubApi>;
type Filter = SkillSummary["scope"] | "all";

export function useSkillsMcpHub(
  baseUrl: string,
  workspaceId: string | null,
  skills: readonly SkillSummary[],
) {
  const api = useMemo(() => createSkillsHubApi(baseUrl), [baseUrl]);
  const [mcp, setMcp] = useState(!workspaceId);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Filter>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [readIndex, setReadIndex] = useState(false);
  const servers = useSecondaryRequest(api.servers);
  const source = useMemo(
    () => (workspaceId && readIndex ? () => api.index(workspaceId) : null),
    [workspaceId, api, readIndex],
  );
  const index = useSecondaryRequest(source);
  const list = index.data?.skills ?? skills;
  const visible = list.filter(
    (item) =>
      (scope === "all" || item.scope === scope) &&
      `${item.id} ${item.name} ${item.trigger_summary}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const close = () => setSelected(null);
  const refresh = () => {
    close();
    if (mcp) void servers.reload();
    else if (readIndex) void index.reload();
    else setReadIndex(true);
  };
  return {
    api,
    mcp,
    query,
    scope,
    selected,
    visible,
    servers,
    index,
    refresh,
    close,
    changeTab: (next: boolean) => {
      close();
      setMcp(next);
    },
    changeScope: (next: Filter) => {
      close();
      setScope(next);
    },
    search: (next: string) => {
      close();
      setQuery(next);
    },
    select: (id: string) => setSelected((current) => (current === id ? null : id)),
  };
}

export function useSkillDetail(api: Api, workspaceId: string, id: string) {
  const read = useCallback(() => api.skill(workspaceId, id), [api, workspaceId, id]);
  return useSecondaryRequest(read);
}

function probeFailure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 409) return "服务已禁用或正忙。";
    if (error.status === 503) return "探测超时。";
    if (error.status === 404) return "未找到该服务。";
  }
  return "探测失败，请检查服务配置。";
}

export function useMcpTools(api: Api, server: HubServer, refresh: () => void) {
  const id = server.id;
  const read = useCallback(() => api.tools(id), [api, id]);
  const cached = useSecondaryRequest(read);
  const [result, setResult] = useState<Awaited<ReturnType<Api["probe"]>>>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const loadSeqRef = useRef(0);
  const busy = useRef(false);
  useLayoutEffect(
    () => () => {
      loadSeqRef.current++;
    },
    [],
  );
  const available = () => server.enabled && server.runnable && !cached.loading && !busy.current;
  const probe = async () => {
    if (!available()) return;
    busy.current = true;
    const seq = ++loadSeqRef.current;
    setPending(true);
    setError("");
    try {
      const tools = await api.probe(id);
      if (seq !== loadSeqRef.current) return;
      setResult(tools);
      refresh();
    } catch (reason) {
      if (seq === loadSeqRef.current) setError(probeFailure(reason));
    } finally {
      busy.current = false;
      if (seq === loadSeqRef.current) setPending(false);
    }
  };
  return { cached, result, error, pending, probe };
}

export type SkillsHub = ReturnType<typeof useSkillsMcpHub>;
