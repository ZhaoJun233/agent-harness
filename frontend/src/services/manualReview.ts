import { z } from "zod";
import { DEFAULT_API_BASE_URL, requestJson } from "./apiTransport";

const reviewSchema = z.object({ text: z.string(), truncated: z.boolean() }).strict().nullable();

export function readManualReview(workspaceId: string, agentId: string, signal: AbortSignal) {
  return requestJson(
    DEFAULT_API_BASE_URL,
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/review`,
    { method: "GET", signal },
    reviewSchema,
  );
}
