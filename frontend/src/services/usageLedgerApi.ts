import { SafeIdSchema } from "../types/protocol";
import { UsageSummarySchema } from "../types/usageLedger";
import { createTransport } from "./apiTransport";

export function readUsageSummary(baseUrl: string, workspaceId: string, offset: number) {
  const ws = SafeIdSchema.parse(workspaceId);
  return createTransport(baseUrl).get(
    `/api/workspaces/${ws}/usage/summary?offset=${offset}&limit=50`,
    UsageSummarySchema.refine((summary) => summary.offset === offset),
  );
}
