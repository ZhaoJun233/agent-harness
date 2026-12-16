import { useMemo, useState } from "react";
import { readUsageSummary } from "../services/usageLedgerApi";
import { useSecondaryRequest } from "./useSecondaryRequest";

export function useUsageLedger(baseUrl: string, workspaceId: string | null) {
  const [page, setPage] = useState({ workspaceId, offset: 0 });
  if (page.workspaceId !== workspaceId) setPage({ workspaceId, offset: 0 });
  const offset = page.workspaceId === workspaceId ? page.offset : 0;
  const setOffset = (value: number) => setPage({ workspaceId, offset: value });
  const [byModel, setByModel] = useState(false);
  const source = useMemo(
    () => (workspaceId ? () => readUsageSummary(baseUrl, workspaceId, offset) : null),
    [baseUrl, workspaceId, offset],
  );
  const request = useSecondaryRequest(source);
  const { data } = request;
  const count = data ? Math.max(data.agent_os.goals_count, data.task_ledger.tasks_count) : 0;
  const limit = data?.limit ?? 50;
  return {
    request,
    offset,
    byModel,
    setByModel,
    hasMore: offset + limit < count,
    previous: () => setOffset(Math.max(0, offset - limit)),
    next: () => setOffset(offset + limit),
  };
}
