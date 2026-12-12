import {
  type CdpStatusResponse,
  CdpStatusResponseSchema,
  type ClosePreviewSessionResponse,
  ClosePreviewSessionResponseSchema,
  type CreateDesignNoteRequest,
  CreatePreviewSessionRequestSchema,
  type DesignNoteResponse,
  DesignNoteResponseSchema,
  type PreviewPortsResponse,
  PreviewPortsResponseSchema,
  type PreviewSessionInfo,
  PreviewSessionInfoSchema,
  PreviewSessionListResponseSchema,
} from "../types/designMode";
import type { createTransport } from "./apiTransport";

type PreviewTransport = Pick<ReturnType<typeof createTransport>, "get" | "post" | "del">;

function previewPath(wsId: string, suffix: string): string {
  return `/api/workspaces/${encodeURIComponent(wsId)}/preview${suffix}`;
}

export function createPreviewApi(transport: PreviewTransport) {
  return {
    probePreviewPorts: (wsId: string): Promise<PreviewPortsResponse> =>
      transport.get(previewPath(wsId, "/ports"), PreviewPortsResponseSchema),
    getPreviewCdpStatus: (wsId: string): Promise<CdpStatusResponse> =>
      transport.get(previewPath(wsId, "/cdp-status"), CdpStatusResponseSchema),
    listPreviewSessions: (wsId: string): Promise<readonly PreviewSessionInfo[]> =>
      transport.get(previewPath(wsId, "/sessions"), PreviewSessionListResponseSchema),
    createPreviewSession: (wsId: string, targetUrl: string): Promise<PreviewSessionInfo> =>
      transport.post(
        previewPath(wsId, "/sessions"),
        PreviewSessionInfoSchema,
        CreatePreviewSessionRequestSchema.parse({
          target_url: targetUrl,
        }),
      ),
    closePreviewSession: (wsId: string, sessionId: string): Promise<ClosePreviewSessionResponse> =>
      transport.del(
        previewPath(wsId, `/sessions/${encodeURIComponent(sessionId)}`),
        ClosePreviewSessionResponseSchema,
      ),
    createDesignNote: (wsId: string, input: CreateDesignNoteRequest): Promise<DesignNoteResponse> =>
      transport.post(previewPath(wsId, "/design-note"), DesignNoteResponseSchema, input),
  } as const;
}
